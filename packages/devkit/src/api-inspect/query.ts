import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { type CommandResult, completeCommand, failCommand } from '../types.js';
import {
  BATCH_OMISSION_HINT,
  condenseMultiLineJsDoc,
  formatCompactComponentDeclaration,
  packDeclarationWhitespace,
  stripComponentFieldDocs,
  stripJsDocComments,
  stripNonPublicClassMembers,
} from './compact.js';
import { formatApiInspectOutput } from './format.js';
import { facadeRank } from './index-cache.js';
import {
  BATCH_CONCISE_TARGET_CHARS,
  BATCH_JSON_TARGET_CHARS,
  BATCH_MAX_RELATED_DECL_CHARS,
  BATCH_MAX_RELATED_TYPES,
  type CachedComponentFields,
  type CompactFacadeSymbol,
  type IndexedAugmentationHit,
  type IndexedFacadeRecord,
  type IndexedFileRecord,
  type IndexedMemberSpan,
  MAX_DECL_CHARS,
  MAX_RELATED_TYPES,
  type ResolvedSymbol,
  type SearchMatch,
  type WgslContractEntry,
} from './types.js';
import { findExactWgslContracts, findPartialWgslContracts, loadWgslContracts } from './wgsl.js';

const BUILTIN_TYPE_NAMES = new Set([
  'Array',
  'ReadonlyArray',
  'Readonly',
  'Partial',
  'Required',
  'Pick',
  'Omit',
  'Record',
  'Extract',
  'Exclude',
  'NonNullable',
  'ReturnType',
  'Parameters',
  'Promise',
  'Map',
  'ReadonlyMap',
  'Set',
  'ReadonlySet',
  'Float32Array',
  'Float64Array',
  'Uint8Array',
  'Uint16Array',
  'Uint32Array',
  'Int32Array',
  'ArrayBuffer',
  'Uint8ClampedArray',
  'Error',
  'unknown',
  'never',
  'void',
  'string',
  'number',
  'boolean',
  'object',
  'symbol',
  'bigint',
  'null',
  'undefined',
]);

export interface IndexStore {
  readonly fileTable: readonly string[];
  readonly files: readonly IndexedFileRecord[];
  /** Cached ECS Component field defaults keyed by `${facade}::${rootSymbol}`. */
  readonly componentDefaults?: Readonly<Record<string, CachedComponentFields>>;
  /** Called once after a query when new Component defaults were extracted from runtime `.mjs`. */
  readonly onComponentDefaultsExtracted?: (
    updates: Readonly<Record<string, CachedComponentFields>>,
  ) => void;
}

interface UnpackedSymbol {
  readonly fileId: number;
  readonly kind: string;
  readonly localName: string;
  readonly nsTargetFileId?: number;
}

function unpackSymbol(exportName: string, packed: CompactFacadeSymbol): UnpackedSymbol {
  return {
    fileId: packed[0],
    kind: packed[1],
    localName: packed[2] ?? exportName,
    ...(packed[3] !== undefined ? { nsTargetFileId: packed[3] } : {}),
  };
}

export class TextCache {
  private readonly cache = new Map<string, string | null>();

  constructor(
    private readonly includeDocs = false,
    private readonly includeNonPublic = false,
  ) {}

  read(filePath: string): string | undefined {
    const existing = this.cache.get(filePath);
    if (existing !== undefined) return existing ?? undefined;
    if (!existsSync(filePath)) {
      this.cache.set(filePath, null);
      return undefined;
    }
    const text = readFileSync(filePath, 'utf8');
    this.cache.set(filePath, text);
    return text;
  }

  private formatText(rawText: string): string {
    let raw = this.includeDocs ? rawText : stripJsDocComments(rawText);
    if (!this.includeNonPublic) raw = stripNonPublicClassMembers(raw);
    return raw.length > MAX_DECL_CHARS
      ? `${raw.slice(0, MAX_DECL_CHARS)}\n// ... (truncated)`
      : raw;
  }

  slice(filePath: string, start: number, end: number): string | undefined {
    const text = this.read(filePath);
    if (text === undefined) return undefined;
    return this.formatText(text.slice(start, end).trim());
  }

  sliceSpans(
    filePath: string,
    start: number,
    end: number,
    extraSpans?: readonly (readonly [number, number])[],
  ): string | undefined {
    const text = this.read(filePath);
    if (text === undefined) return undefined;
    if (!extraSpans || extraSpans.length === 0) {
      return this.formatText(text.slice(start, end).trim());
    }
    const parts = [text.slice(start, end).trim()];
    for (const [s, e] of extraSpans) {
      const part = text.slice(s, e).trim();
      if (part.length > 0) parts.push(part);
    }
    return this.formatText(parts.join('\n'));
  }
}

interface TypeRef {
  readonly ns?: string;
  readonly name: string;
}

function collectReferencedTypes(declText: string): readonly TypeRef[] {
  const seen = new Set<string>();
  const refs: TypeRef[] = [];
  for (const m of declText.matchAll(/\b(?:([A-Za-z_$][A-Za-z0-9_$]*)\.)?([A-Z][A-Za-z0-9_]*)\b/g)) {
    const ns = m[1];
    const name = m[2];
    if (!name || BUILTIN_TYPE_NAMES.has(name)) continue;
    const key = ns ? `${ns}.${name}` : name;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ns ? { ns, name } : { name });
  }
  return refs;
}

function collectPriorityTypeRefs(declText: string): readonly TypeRef[] {
  const priorityChunks: string[] = [];
  for (const m of declText.matchAll(/\bextends\s+([^{;]+)/g)) {
    if (m[1]) priorityChunks.push(m[1]);
  }
  for (const m of declText.matchAll(
    /\b(?:Pick|Omit|Partial|Required|Readonly|Extract|Exclude)<\s*([A-Za-z_$][A-Za-z0-9_$.]*)/g,
  )) {
    if (m[1]) priorityChunks.push(m[1]);
  }
  if (/^(?:export\s+)?type\s+[A-Za-z_$]/.test(declText) && declText.length < 600) {
    const eq = declText.indexOf('=');
    if (eq >= 0) priorityChunks.push(declText.slice(eq + 1));
  }
  return collectReferencedTypes(priorityChunks.join('\n'));
}

function findTopLevelReturnSplit(decl: string): number {
  const parenStart = decl.indexOf('(');
  if (parenStart < 0) return -1;
  let depth = 0;
  for (let i = parenStart; i < decl.length; i++) {
    const ch = decl[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        const rest = decl.slice(i + 1);
        const colonOffset = rest.match(/^\s*:/)?.[0].length;
        return colonOffset !== undefined ? i + 1 + colonOffset : -1;
      }
    }
  }
  return -1;
}

interface ResolvedDeclRef {
  readonly fileId: number;
  readonly text: string;
}

interface ExportTarget {
  readonly fileId: number;
  readonly localName: string;
  readonly kind: string;
  readonly nsTargetFileId?: number;
}

function resolveExportInFile(
  fileId: number,
  exportName: string,
  store: IndexStore,
  visited = new Set<number>(),
): ExportTarget | undefined {
  if (visited.has(fileId)) return undefined;
  visited.add(fileId);
  const rec = store.files[fileId];
  if (!rec) return undefined;
  const local = rec.locals?.[exportName];
  if (local) return { fileId, localName: exportName, kind: local.kind };
  const nsTarget = rec.nsExports?.[exportName];
  if (nsTarget !== undefined) {
    return { fileId, localName: exportName, kind: 'namespace', nsTargetFileId: nsTarget };
  }
  const namedRe = rec.namedReExports?.[exportName];
  if (namedRe) {
    return resolveExportInFile(namedRe[0], namedRe[1] ?? exportName, store, visited);
  }
  for (const targetId of rec.reExports ?? []) {
    const found = resolveExportInFile(targetId, exportName, store, visited);
    if (found) return found;
  }
  return undefined;
}

function collectAllExportsInFile(
  fileId: number,
  store: IndexStore,
  visited = new Set<number>(),
  out = new Map<string, ExportTarget>(),
): Map<string, ExportTarget> {
  if (visited.has(fileId)) return out;
  visited.add(fileId);
  const rec = store.files[fileId];
  if (!rec) return out;
  for (const [name, local] of Object.entries(rec.locals ?? {})) {
    if (!out.has(name)) out.set(name, { fileId, localName: name, kind: local.kind });
  }
  for (const [name, nsTarget] of Object.entries(rec.nsExports ?? {})) {
    if (!out.has(name)) {
      out.set(name, { fileId, localName: name, kind: 'namespace', nsTargetFileId: nsTarget });
    }
  }
  for (const [name, ref] of Object.entries(rec.namedReExports ?? {})) {
    if (!out.has(name)) {
      const found = resolveExportInFile(ref[0], ref[1] ?? name, store);
      if (found) out.set(name, found);
    }
  }
  for (const targetId of rec.reExports ?? []) {
    collectAllExportsInFile(targetId, store, visited, out);
  }
  return out;
}

function sliceLocal(
  fileId: number,
  localName: string,
  store: IndexStore,
  textCache: TextCache,
): ResolvedDeclRef | undefined {
  const local = store.files[fileId]?.locals?.[localName];
  const filePath = store.fileTable[fileId];
  if (!local || !filePath) return undefined;
  const text = textCache.sliceSpans(filePath, local.start, local.end, local.extraSpans);
  return text !== undefined ? { fileId, text } : undefined;
}

function resolveIdentifierInStore(
  identName: string,
  fromFileId: number,
  store: IndexStore,
  textCache: TextCache,
  namespaceAlias?: string,
): ResolvedDeclRef | undefined {
  const fileRec = store.files[fromFileId];
  if (!fileRec) return undefined;
  if (!namespaceAlias) {
    const direct = sliceLocal(fromFileId, identName, store, textCache);
    if (direct) return direct;
    const imp = fileRec.imports?.[identName];
    if (!imp) return undefined;
    const target = resolveExportInFile(imp[0], imp[1] ?? identName, store);
    return target ? sliceLocal(target.fileId, target.localName, store, textCache) : undefined;
  }
  const nsTarget = fileRec.nsImports?.[namespaceAlias];
  if (nsTarget === undefined) return undefined;
  const target = resolveExportInFile(nsTarget, identName, store);
  return target ? sliceLocal(target.fileId, target.localName, store, textCache) : undefined;
}

interface RelatedTypeOptions {
  readonly maxDepth: number;
  readonly maxRelated: number;
  readonly skipSecondary: boolean;
  readonly maxDeclChars?: number;
}

const DEFAULT_RELATED_OPTIONS: RelatedTypeOptions = {
  maxDepth: 4,
  maxRelated: MAX_RELATED_TYPES,
  skipSecondary: false,
};

const CONCISE_BATCH_RELATED_OPTIONS: RelatedTypeOptions = {
  maxDepth: 1,
  maxRelated: BATCH_MAX_RELATED_TYPES,
  skipSecondary: true,
  maxDeclChars: BATCH_MAX_RELATED_DECL_CHARS,
};

function resolveRelatedTypes(
  initialDecl: string,
  initialFileId: number,
  skipName: string,
  store: IndexStore,
  textCache: TextCache,
  sharedEmitted?: Set<string>,
  options: RelatedTypeOptions = DEFAULT_RELATED_OPTIONS,
): readonly string[] {
  const seen = new Set<string>([skipName]);
  const related: string[] = [];

  const returnSplit = findTopLevelReturnSplit(initialDecl);
  const primarySegment = returnSplit >= 0 ? initialDecl.slice(0, returnSplit) : initialDecl;
  const secondarySegment = returnSplit >= 0 ? initialDecl.slice(returnSplit) : '';

  interface QueueItem {
    readonly ref: TypeRef;
    readonly fileId: number;
    readonly depth: number;
  }

  const expand = (seeds: readonly TypeRef[], maxDepth: number): void => {
    const highQueue: QueueItem[] = [];
    const normalQueue: QueueItem[] = seeds.map((ref) => ({ ref, fileId: initialFileId, depth: 1 }));
    while (
      (highQueue.length > 0 || normalQueue.length > 0) &&
      related.length < options.maxRelated
    ) {
      const item = highQueue.shift() ?? normalQueue.shift();
      if (!item || seen.has(item.ref.name)) continue;
      seen.add(item.ref.name);
      const resolved = resolveIdentifierInStore(
        item.ref.name,
        item.fileId,
        store,
        textCache,
        item.ref.ns,
      );
      if (!resolved) continue;
      if (options.maxDeclChars !== undefined && resolved.text.length > options.maxDeclChars)
        continue;
      const emitKey = `${resolved.fileId}\0${item.ref.name}`;
      if (sharedEmitted) {
        if (sharedEmitted.has(emitKey)) continue;
        sharedEmitted.add(emitKey);
      }
      related.push(resolved.text);
      if (item.depth >= maxDepth) continue;
      const priorityRefs = collectPriorityTypeRefs(resolved.text);
      const priorityNames = new Set(priorityRefs.map((r) => r.name));
      for (const nextRef of priorityRefs) {
        if (!seen.has(nextRef.name)) {
          highQueue.push({ ref: nextRef, fileId: resolved.fileId, depth: item.depth + 1 });
        }
      }
      for (const nextRef of collectReferencedTypes(resolved.text)) {
        if (!seen.has(nextRef.name) && !priorityNames.has(nextRef.name)) {
          normalQueue.push({ ref: nextRef, fileId: resolved.fileId, depth: item.depth + 1 });
        }
      }
    }
  };

  expand(collectReferencedTypes(primarySegment), options.maxDepth);
  if (!options.skipSecondary && secondarySegment && related.length < options.maxRelated) {
    expand(collectReferencedTypes(secondarySegment), 1);
  }
  return related;
}

const COMPONENT_DECL_RE = /\bComponent<["'][^"']+["'],\s*\{/;

function serializeComponentDefaultValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { __forgeaxNum: 'NaN' };
    if (!Number.isFinite(value)) return { __forgeaxNum: value > 0 ? 'Infinity' : '-Infinity' };
    return Math.round(value * 1e6) / 1e6;
  }
  if (typeof value === 'boolean' || value === null || typeof value === 'string') return value;
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const arr = Array.from(value as unknown as ArrayLike<number>);
    if (arr.length <= 8) {
      return arr.map((n) => serializeComponentDefaultValue(n));
    }
    return undefined;
  }
  if (
    Array.isArray(value) &&
    value.length <= 8 &&
    value.every((v) => typeof v !== 'object' || v === null)
  ) {
    return value.map((v) => serializeComponentDefaultValue(v));
  }
  return undefined;
}

function hydrateComponentDefaultValue(value: unknown): unknown {
  if (value !== null && typeof value === 'object') {
    if (Array.isArray(value)) return value.map((item) => hydrateComponentDefaultValue(item));
    const tag = (value as { readonly __forgeaxNum?: unknown }).__forgeaxNum;
    if (tag === 'NaN') return Number.NaN;
    if (tag === 'Infinity') return Number.POSITIVE_INFINITY;
    if (tag === '-Infinity') return Number.NEGATIVE_INFINITY;
  }
  return value;
}

function hydrateComponentFields(fields: CachedComponentFields): CachedComponentFields {
  const out: Record<string, { readonly default?: unknown }> = {};
  for (const [name, spec] of Object.entries(fields)) {
    out[name] = 'default' in spec ? { default: hydrateComponentDefaultValue(spec.default) } : spec;
  }
  return out;
}

function extractSerializableComponentFields(
  fieldsObj: Record<string, { readonly default?: unknown }>,
): CachedComponentFields {
  const out: Record<string, { readonly default?: unknown }> = {};
  for (const [name, spec] of Object.entries(fieldsObj)) {
    if (spec === null || typeof spec !== 'object' || !('default' in spec)) continue;
    const serialized = serializeComponentDefaultValue(spec.default);
    if (serialized !== undefined) out[name] = { default: serialized };
  }
  return out;
}

interface ComponentDefaultsContext {
  readonly cached: Map<string, CachedComponentFields>;
  readonly extracted: Record<string, CachedComponentFields>;
  readonly loadedFacades: Set<string>;
}

function createComponentDefaultsContext(store: IndexStore): ComponentDefaultsContext {
  const cached = new Map<string, CachedComponentFields>();
  if (store.componentDefaults !== undefined) {
    for (const [k, v] of Object.entries(store.componentDefaults)) {
      cached.set(k, hydrateComponentFields(v));
    }
  }
  return { cached, extracted: {}, loadedFacades: new Set() };
}

function recordComponentDefaultsEntry(
  defaultsCtx: ComponentDefaultsContext,
  entryKey: string,
  rawFields: Record<string, { readonly default?: unknown }>,
): void {
  const serialized = extractSerializableComponentFields(rawFields);
  defaultsCtx.cached.set(entryKey, hydrateComponentFields(serialized));
  defaultsCtx.extracted[entryKey] = serialized;
}

function readObjectFieldsProperty(
  value: unknown,
): Record<string, { default?: unknown }> | undefined {
  if (value === null || typeof value !== 'object' || !('fields' in value)) return undefined;
  const candidate = (value as { fields?: unknown }).fields;
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return undefined;
  }
  return candidate as Record<string, { default?: unknown }>;
}

function populateFacadeComponentDefaults(
  facade: string,
  mod: Record<string, unknown>,
  defaultsCtx: ComponentDefaultsContext,
): void {
  if (defaultsCtx.loadedFacades.has(facade)) return;
  defaultsCtx.loadedFacades.add(facade);
  for (const [exportName, exportVal] of Object.entries(mod)) {
    const candidate = readObjectFieldsProperty(exportVal);
    if (candidate !== undefined) {
      recordComponentDefaultsEntry(defaultsCtx, `${facade}::${exportName}`, candidate);
    }
  }
}

async function loadComponentFieldsFromRuntime(
  facade: string,
  runtimePath: string,
  rootSymbol: string,
  cacheKey: string,
  defaultsCtx?: ComponentDefaultsContext,
): Promise<Record<string, { default?: unknown }> | undefined> {
  try {
    const mod = (await import(pathToFileURL(runtimePath).href)) as Record<string, unknown>;
    // Populate defaults for EVERY Component exported by this facade in one pass
    // so subsequent queries against any Component in the facade need zero runtime imports.
    if (defaultsCtx !== undefined) populateFacadeComponentDefaults(facade, mod, defaultsCtx);
    const fields = readObjectFieldsProperty(mod[rootSymbol]);
    if (defaultsCtx !== undefined && !defaultsCtx.cached.has(cacheKey)) {
      if (fields !== undefined) recordComponentDefaultsEntry(defaultsCtx, cacheKey, fields);
      else {
        defaultsCtx.cached.set(cacheKey, {});
        defaultsCtx.extracted[cacheKey] = {};
      }
    }
    return fields;
  } catch {
    return undefined;
  }
}

async function annotateComponentDefaults(
  decl: string,
  facade: string,
  runtimePath: string | undefined,
  rootSymbol: string,
  includeDocs = false,
  defaultsCtx?: ComponentDefaultsContext,
): Promise<string> {
  if (!COMPONENT_DECL_RE.test(decl)) return decl;
  const cacheKey = `${facade}::${rootSymbol}`;
  const cachedFields = defaultsCtx?.cached.get(cacheKey);
  if (cachedFields !== undefined) {
    return formatCompactComponentDeclaration(decl, cachedFields, includeDocs);
  }
  const fields =
    runtimePath === undefined
      ? undefined
      : await loadComponentFieldsFromRuntime(
          facade,
          runtimePath,
          rootSymbol,
          cacheKey,
          defaultsCtx,
        );
  return formatCompactComponentDeclaration(decl, fields, includeDocs);
}

function summarizeRuntimeNumber(value: number): number | string {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
  return value;
}

function summarizeRuntimeTypedArray(view: ArrayBufferView): readonly (number | string)[] {
  const arr = Array.from(view as unknown as ArrayLike<number>).map((n) =>
    Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : summarizeRuntimeNumber(n),
  );
  return arr.length <= 16 ? arr : [...arr.slice(0, 16), `...(${arr.length} items)`];
}

function summarizeRuntimeValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'number') return summarizeRuntimeNumber(value);
  if (value === null || value === undefined || typeof value !== 'object') {
    return typeof value === 'function' ? '[Function]' : value;
  }
  if (depth >= 4) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    return summarizeRuntimeTypedArray(value);
  }
  if (Array.isArray(value)) {
    const capped = value.slice(0, 80).map((item) => summarizeRuntimeValue(item, depth + 1));
    return value.length > 80 ? [...capped, `...(${value.length} total)`] : capped;
  }
  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  const isFieldSpec = 'type' in value && 'arrayMeta' in value;
  for (const [k, v] of entries.slice(0, 80)) {
    if (isFieldSpec && k === 'arrayMeta') continue;
    out[k] = summarizeRuntimeValue(v, depth + 1);
  }
  if (entries.length > 80) out['...'] = `(${entries.length} keys total)`;
  return out;
}

async function resolveRuntimeExportValue(
  runtimePath: string | undefined,
  rootSymbol: string,
  memberPath: readonly string[],
): Promise<unknown> {
  if (!runtimePath) return undefined;
  try {
    const mod = (await import(pathToFileURL(runtimePath).href)) as Record<string, unknown>;
    let cur: unknown = mod[rootSymbol];
    for (const seg of memberPath) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
    return cur === undefined ? undefined : summarizeRuntimeValue(cur);
  } catch {
    return undefined;
  }
}

export function listFacadeExportsFromIndex(
  facadeName: string,
  record: IndexedFacadeRecord,
  limit: number,
): CommandResult<unknown> {
  const symbols = Object.entries(record.symbols)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, packed]) => ({ name, kind: packed[1] }));
  return completeCommand({
    facade: facadeName,
    importPath: record.importPath,
    totalExports: symbols.length,
    symbols: symbols.slice(0, limit),
    truncated: symbols.length > limit,
  });
}

function compareFacadeOrder(a: string, b: string): number {
  return facadeRank(a) - facadeRank(b) || a.localeCompare(b);
}

interface RankedSearchHit {
  readonly tier: number;
  readonly facade: string;
  readonly match: SearchMatch;
}

function addSymbolSearchHits(
  facadeName: string,
  record: IndexedFacadeRecord,
  store: IndexStore,
  needle: string,
  seenSymbols: Set<string>,
  seenMembers: Set<string>,
  hits: RankedSearchHit[],
): void {
  for (const [name, packed] of Object.entries(record.symbols)) {
    const sym = unpackSymbol(name, packed);
    const lower = name.toLowerCase();
    if (lower.includes(needle)) {
      const key = `${sym.fileId}\0${sym.localName}\0${name}`;
      if (!seenSymbols.has(key)) {
        seenSymbols.add(key);
        const tier = lower === needle ? 0 : lower.startsWith(needle) ? 1 : 2;
        hits.push({
          tier,
          facade: facadeName,
          match: { facade: facadeName, importPath: record.importPath, name, kind: sym.kind },
        });
      }
    }
    const members = store.files[sym.fileId]?.locals?.[sym.localName]?.members;
    if (!members) continue;
    for (const [member, span] of Object.entries(members)) {
      if (span.nonPublic) continue;
      const mLower = member.toLowerCase();
      const fullLower = `${lower}.${mLower}`;
      if (!mLower.includes(needle) && !fullLower.includes(needle)) continue;
      const mKey = `${sym.fileId}\0${sym.localName}\0${member}`;
      if (seenMembers.has(mKey)) continue;
      seenMembers.add(mKey);
      const tier = mLower === needle || fullLower === needle ? 4 : 6;
      hits.push({
        tier,
        facade: facadeName,
        match: {
          facade: facadeName,
          importPath: record.importPath,
          name: `${name}.${member}`,
          kind: 'member',
          owner: name,
          member,
        },
      });
    }
  }
}

function addAugmentationSearchHits(
  facadeName: string,
  record: IndexedFacadeRecord,
  needle: string,
  seenMembers: Set<string>,
  hits: RankedSearchHit[],
): void {
  if (!record.augmentationMembers) return;
  for (const [member, entries] of Object.entries(record.augmentationMembers)) {
    const mLower = member.toLowerCase();
    for (const entry of entries) {
      const fullName = `${entry.symbol}.${member}`;
      const fullLower = fullName.toLowerCase();
      if (!mLower.includes(needle) && !fullLower.includes(needle)) continue;
      const key = `${entry.fileId}\0${entry.symbol}\0${member}`;
      if (seenMembers.has(key)) continue;
      seenMembers.add(key);
      const tier = mLower === needle || fullLower === needle ? 3 : 5;
      hits.push({
        tier,
        facade: facadeName,
        match: {
          facade: facadeName,
          importPath: record.importPath,
          name: fullName,
          kind: 'augmentation-member',
          owner: entry.symbol,
          member,
          moduleSpecifier: entry.moduleSpecifier,
        },
      });
    }
  }
}

export function searchIndex(
  search: string,
  facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[],
  store: IndexStore,
  limit: number,
): CommandResult<unknown> {
  const needle = search.toLowerCase();
  const seenSymbols = new Set<string>();
  const seenMembers = new Set<string>();
  const hits: RankedSearchHit[] = [];

  for (const [facadeName, record] of facadeEntries) {
    addSymbolSearchHits(facadeName, record, store, needle, seenSymbols, seenMembers, hits);
    addAugmentationSearchHits(facadeName, record, needle, seenMembers, hits);
  }
  hits.sort(
    (a, b) =>
      a.tier - b.tier ||
      compareFacadeOrder(a.facade, b.facade) ||
      a.match.name.localeCompare(b.match.name),
  );
  const matches = hits.map((h) => h.match);
  return completeCommand({
    search,
    totalMatches: matches.length,
    matches: matches.slice(0, limit),
    truncated: matches.length > limit,
  });
}

type MemberResolveOutcome =
  | { readonly kind: 'found'; readonly decl: string; readonly declFileId: number }
  | {
      readonly kind: 'missing';
      readonly ownerPrefix: string;
      readonly missingSegment: string;
      readonly availableMembers: readonly string[];
    };

function publicMemberNames(
  members: Readonly<Record<string, IndexedMemberSpan>> | undefined,
): readonly string[] {
  if (!members) return [];
  const names: string[] = [];
  for (const [name, span] of Object.entries(members)) {
    if (!span.nonPublic) names.push(name);
  }
  return names;
}

function commonPrefixLength(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let curr = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ac = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ac === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        (prev[j] as number) + 1,
        (curr[j - 1] as number) + 1,
        (prev[j - 1] as number) + cost,
      );
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n] as number;
}

function rankMemberSuggestions(
  missing: string,
  members: readonly string[],
  ownerPrefix: string,
  limit = 8,
): readonly string[] {
  if (members.length === 0) return [];
  const needle = missing.toLowerCase();
  const scored = members.map((name) => {
    const cand = name.toLowerCase();
    const prefixLen = commonPrefixLength(needle, cand);
    const tier = cand.startsWith(needle)
      ? 0
      : cand.length >= 2 && needle.startsWith(cand)
        ? 1
        : cand.includes(needle) || (cand.length >= 3 && needle.includes(cand))
          ? 2
          : prefixLen >= 2
            ? 3
            : 4;
    return {
      name,
      tier,
      dist: levenshteinDistance(needle, cand),
      prefixLen,
      lenDiff: Math.abs(cand.length - needle.length),
    };
  });
  scored.sort(
    (a, b) =>
      a.tier - b.tier ||
      a.dist - b.dist ||
      b.prefixLen - a.prefixLen ||
      a.lenDiff - b.lenDiff ||
      a.name.localeCompare(b.name),
  );
  return scored.slice(0, limit).map((s) => `${ownerPrefix}.${s.name}`);
}

function resolveMemberFromStore(
  sym: UnpackedSymbol,
  rawQuery: string,
  ownerRoot: string,
  memberPath: readonly string[],
  store: IndexStore,
  textCache: TextCache,
  includeNonPublic = false,
): MemberResolveOutcome | undefined {
  const local = store.files[sym.fileId]?.locals?.[sym.localName];
  const filePath = store.fileTable[sym.fileId];
  if (!local || !filePath) return undefined;
  let currentMembers = local.members;
  let ownerPrefix = ownerRoot;
  let matched: IndexedMemberSpan | undefined;
  for (const seg of memberPath) {
    const candidate = currentMembers?.[seg];
    if (!candidate || (candidate.nonPublic && !includeNonPublic)) {
      return {
        kind: 'missing',
        ownerPrefix,
        missingSegment: seg,
        availableMembers: publicMemberNames(currentMembers),
      };
    }
    matched = candidate;
    ownerPrefix = `${ownerPrefix}.${seg}`;
    currentMembers = candidate.members;
  }
  if (!matched) return undefined;
  if (matched.typeofTarget) {
    const expanded = resolveIdentifierInStore(matched.typeofTarget, sym.fileId, store, textCache);
    if (expanded) {
      return {
        kind: 'found',
        decl: `${rawQuery}: ${expanded.text}`,
        declFileId: expanded.fileId,
      };
    }
  }
  const memberText = textCache.sliceSpans(filePath, matched.start, matched.end, matched.extraSpans);
  if (memberText === undefined) return undefined;
  const formatted =
    matched.extraSpans && matched.extraSpans.length > 0
      ? `${rawQuery}:\n${memberText}`
      : `${rawQuery}: ${memberText}`;
  return { kind: 'found', decl: formatted, declFileId: sym.fileId };
}

function resolveNamespaceFromStore(
  sym: UnpackedSymbol,
  rawQuery: string,
  ownerRoot: string,
  memberPath: readonly string[],
  store: IndexStore,
  textCache: TextCache,
  includeNonPublic = false,
): MemberResolveOutcome | undefined {
  const targetFileId = sym.nsTargetFileId;
  if (targetFileId === undefined) return undefined;
  if (memberPath.length > 0) {
    const memberName = memberPath[0] as string;
    const memberExp = resolveExportInFile(targetFileId, memberName, store);
    if (!memberExp) {
      const allExports = collectAllExportsInFile(targetFileId, store);
      return {
        kind: 'missing',
        ownerPrefix: ownerRoot,
        missingSegment: memberName,
        availableMembers: [...allExports.keys()],
      };
    }
    const memberSym: UnpackedSymbol = {
      fileId: memberExp.fileId,
      kind: memberExp.kind,
      localName: memberExp.localName,
      ...(memberExp.nsTargetFileId !== undefined
        ? { nsTargetFileId: memberExp.nsTargetFileId }
        : {}),
    };
    if (memberPath.length > 1) {
      return resolveMemberFromStore(
        memberSym,
        rawQuery,
        `${ownerRoot}.${memberName}`,
        memberPath.slice(1),
        store,
        textCache,
        includeNonPublic,
      );
    }
    if (memberExp.nsTargetFileId !== undefined) {
      return resolveNamespaceFromStore(
        memberSym,
        rawQuery,
        `${ownerRoot}.${memberName}`,
        [],
        store,
        textCache,
        includeNonPublic,
      );
    }
    const sliced = sliceLocal(memberExp.fileId, memberExp.localName, store, textCache);
    if (sliced) {
      const decl = sliced.text.includes('\n')
        ? `${rawQuery}:\n${sliced.text}`
        : `${rawQuery}: ${sliced.text}`;
      return { kind: 'found', decl, declFileId: sliced.fileId };
    }
    return undefined;
  }
  const allExports = collectAllExportsInFile(targetFileId, store);
  const lines: string[] = [`export namespace ${sym.localName} {`];
  for (const [name, exp] of [...allExports.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sliced = !exp.nsTargetFileId
      ? sliceLocal(exp.fileId, exp.localName, store, textCache)
      : undefined;
    const sig = sliced ? (sliced.text.split('\n')[0] ?? name) : `${exp.kind} ${name}`;
    lines.push(`  ${sig}`);
    if (lines.join('\n').length > MAX_DECL_CHARS) {
      lines.push('  // ... (truncated; query <namespace>.<member> for full signature)');
      break;
    }
  }
  lines.push('}');
  return { kind: 'found', decl: lines.join('\n'), declFileId: targetFileId };
}

function resolveAugmentationFallback(
  rawQuery: string,
  facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[],
  store: IndexStore,
  textCache: TextCache,
  sharedEmitted?: Set<string>,
  relatedOptions: RelatedTypeOptions = DEFAULT_RELATED_OPTIONS,
): readonly ResolvedSymbol[] {
  const parts = rawQuery.split('.').filter(Boolean);
  const wantOwner = parts.length >= 2 ? parts[0] : undefined;
  const wantMember = parts.length >= 2 ? parts[1] : parts[0];
  if (!wantMember) return [];
  const results: ResolvedSymbol[] = [];
  const seen = new Set<string>();
  for (const [facadeName, record] of facadeEntries) {
    const list: readonly IndexedAugmentationHit[] | undefined =
      record.augmentationMembers?.[wantMember];
    if (!list) continue;
    for (const hit of list) {
      if (wantOwner && hit.symbol !== wantOwner) continue;
      const key = `${hit.fileId}\0${hit.symbol}\0${wantMember}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const filePath = store.fileTable[hit.fileId];
      const decl = filePath ? textCache.slice(filePath, hit.start, hit.end) : undefined;
      if (!decl) continue;
      const relatedTypes = resolveRelatedTypes(
        decl,
        hit.fileId,
        hit.symbol,
        store,
        textCache,
        sharedEmitted,
        relatedOptions,
      );
      results.push({
        name: `${hit.symbol}.${wantMember}`,
        kind: 'augmentation-member',
        facade: facadeName,
        importPath: record.importPath,
        moduleSpecifier: hit.moduleSpecifier,
        member: wantMember,
        declaration: decl,
        ...(relatedTypes.length > 0 ? { relatedTypes } : {}),
      });
    }
  }
  return results;
}

function suggestSimilarFromIndex(
  rootSymbol: string,
  facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[],
): readonly string[] {
  const needle = rootSymbol.toLowerCase();
  const suggestions: string[] = [];
  const seen = new Set<string>();
  for (const [facadeName, record] of facadeEntries) {
    for (const name of Object.keys(record.symbols)) {
      if (!name.toLowerCase().includes(needle)) continue;
      const label = `${facadeName}:${name}`;
      if (seen.has(label)) continue;
      seen.add(label);
      suggestions.push(label);
      if (suggestions.length >= 12) return suggestions;
    }
  }
  return suggestions;
}

interface RecordedMemberMiss {
  readonly ownerPrefix: string;
  readonly missingSegment: string;
  readonly availableMembers: readonly string[];
  readonly facade: string;
  readonly importPath: string;
}

function buildMemberNotFoundError(
  rawQuery: string,
  miss: RecordedMemberMiss,
): CommandResult<unknown> {
  const suggestions = rankMemberSuggestions(
    miss.missingSegment,
    miss.availableMembers,
    miss.ownerPrefix,
    8,
  );
  const hint =
    suggestions.length > 0
      ? `Member "${miss.missingSegment}" not found on ${miss.ownerPrefix} (${miss.importPath}). Closest public members: ${suggestions.join(', ')}`
      : `Member "${miss.missingSegment}" not found on ${miss.ownerPrefix} (${miss.importPath}). Query \`forgeax api ${miss.ownerPrefix}\` to inspect ${miss.ownerPrefix}.`;
  return failCommand(
    'api-member-not-found',
    `public member "${miss.missingSegment}" on ${miss.ownerPrefix} (${miss.importPath})`,
    hint,
    {
      query: rawQuery,
      owner: miss.ownerPrefix,
      missingMember: miss.missingSegment,
      facade: miss.facade,
      importPath: miss.importPath,
      suggestions,
    },
  );
}

async function queryExactFromIndex(
  rawQuery: string,
  facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[],
  explicitFacade: boolean,
  includeValues: boolean,
  store: IndexStore,
  textCache: TextCache,
  getWgslContracts: () => readonly WgslContractEntry[],
  sharedEmitted?: Set<string>,
  relatedOptions: RelatedTypeOptions = DEFAULT_RELATED_OPTIONS,
  includeDocs = false,
  defaultsCtx?: ComponentDefaultsContext,
  includeNonPublic = false,
): Promise<CommandResult<unknown>> {
  const segments = rawQuery.split('.').filter(Boolean);
  const rootSymbol = segments[0];
  const memberPath = segments.slice(1);
  if (!rootSymbol) {
    return failCommand(
      'api-query-empty',
      'a symbol name like Materials.standard or WaterZoneInput',
      'Pass a symbol name, --search <term>, or --wgsl <term>.',
      {},
    );
  }
  const dedupeMap = new Map<
    string,
    { symbol: ResolvedSymbol; extra: string[]; runtimePath?: string }
  >();
  let memberMiss: RecordedMemberMiss | undefined;
  const scanEntries = (list: readonly (readonly [string, IndexedFacadeRecord])[]): void => {
    for (const [facadeName, record] of list) {
      const packed = record.symbols[rootSymbol];
      if (!packed) continue;
      const sym = unpackSymbol(rootSymbol, packed);
      const dedupeKey = `${sym.fileId}\0${sym.localName}`;
      const existing = dedupeMap.get(dedupeKey);
      if (existing) {
        if (!existing.extra.includes(record.importPath)) existing.extra.push(record.importPath);
        continue;
      }
      const outcome: MemberResolveOutcome | undefined =
        sym.nsTargetFileId !== undefined
          ? resolveNamespaceFromStore(
              sym,
              rawQuery,
              rootSymbol,
              memberPath,
              store,
              textCache,
              includeNonPublic,
            )
          : memberPath.length > 0
            ? resolveMemberFromStore(
                sym,
                rawQuery,
                rootSymbol,
                memberPath,
                store,
                textCache,
                includeNonPublic,
              )
            : (() => {
                const sliced = sliceLocal(sym.fileId, sym.localName, store, textCache);
                return sliced
                  ? { kind: 'found' as const, decl: sliced.text, declFileId: sliced.fileId }
                  : undefined;
              })();
      if (!outcome) continue;
      if (outcome.kind === 'missing') {
        if (
          memberMiss === undefined ||
          (memberMiss.availableMembers.length === 0 && outcome.availableMembers.length > 0)
        ) {
          memberMiss = {
            ownerPrefix: outcome.ownerPrefix,
            missingSegment: outcome.missingSegment,
            availableMembers: outcome.availableMembers,
            facade: facadeName,
            importPath: record.importPath,
          };
        }
        continue;
      }
      sharedEmitted?.add(`${outcome.declFileId}\0${sym.localName}`);
      const relatedTypes = resolveRelatedTypes(
        outcome.decl,
        outcome.declFileId,
        rootSymbol,
        store,
        textCache,
        sharedEmitted,
        relatedOptions,
      );
      dedupeMap.set(dedupeKey, {
        ...(record.runtimePath !== undefined ? { runtimePath: record.runtimePath } : {}),
        symbol: {
          name: rootSymbol,
          kind: sym.kind,
          facade: facadeName,
          importPath: record.importPath,
          declaration: outcome.decl,
          ...(memberPath.length > 0 ? { member: memberPath.join('.') } : {}),
          ...(relatedTypes.length > 0 ? { relatedTypes } : {}),
        },
        extra: [],
      });
    }
  };

  const topLevel = facadeEntries.filter(([name]) => !name.includes('/'));
  if (explicitFacade) {
    scanEntries(facadeEntries);
  } else {
    scanEntries(topLevel);
    if (dedupeMap.size === 0) {
      scanEntries(facadeEntries.filter(([name]) => name.includes('/')));
    }
  }

  const results: ResolvedSymbol[] = [];
  for (const { symbol, extra, runtimePath } of dedupeMap.values()) {
    const declaration =
      memberPath.length === 0
        ? await annotateComponentDefaults(
            symbol.declaration,
            symbol.facade,
            runtimePath,
            rootSymbol,
            includeDocs,
            defaultsCtx,
          )
        : symbol.declaration;
    const runtimeValue = includeValues
      ? await resolveRuntimeExportValue(runtimePath, rootSymbol, memberPath)
      : undefined;
    results.push({
      ...symbol,
      declaration,
      ...(extra.length > 0 ? { alsoExportedFrom: extra } : {}),
      ...(runtimeValue !== undefined ? { runtimeValue } : {}),
    });
  }

  if (results.length === 0) {
    const augMatches = resolveAugmentationFallback(
      rawQuery,
      facadeEntries,
      store,
      textCache,
      sharedEmitted,
      relatedOptions,
    );
    if (augMatches.length > 0) {
      return completeCommand({
        query: rawQuery,
        matchCount: augMatches.length,
        matches: augMatches,
      });
    }
    if (memberMiss !== undefined) {
      return buildMemberNotFoundError(rawQuery, memberMiss);
    }
  }

  if (results.length === 0 && !explicitFacade) {
    const wgslContracts = getWgslContracts();
    const exactWgsl = findExactWgslContracts(rawQuery, wgslContracts);
    if (exactWgsl.length > 0) {
      return completeCommand({
        query: rawQuery,
        wgsl: rawQuery,
        source: 'wgsl',
        matchCount: exactWgsl.length,
        matches: exactWgsl,
      });
    }
    const suggestions = suggestSimilarFromIndex(rootSymbol, facadeEntries);
    const wgslHints = findPartialWgslContracts(rootSymbol, wgslContracts, 4).map(
      (c) => `wgsl:${c.name}`,
    );
    const allSuggestions = [...suggestions, ...wgslHints];
    return failCommand(
      'api-symbol-not-found',
      `public export matching "${rawQuery}" in @forgeax/engine`,
      allSuggestions.length > 0
        ? `Closest public symbols: ${allSuggestions.join(', ')}`
        : 'Use `forgeax api --search <term>`, `forgeax api --wgsl <term>`, or `forgeax api` to list facades.',
      { query: rawQuery, suggestions: allSuggestions },
    );
  }

  if (results.length === 0) {
    const suggestions = suggestSimilarFromIndex(rootSymbol, facadeEntries);
    return failCommand(
      'api-symbol-not-found',
      `public export matching "${rawQuery}" in @forgeax/engine`,
      suggestions.length > 0
        ? `Closest public symbols: ${suggestions.join(', ')}`
        : 'Use `forgeax api --search <term>` or `forgeax api` to list facades.',
      { query: rawQuery, suggestions },
    );
  }
  return completeCommand({ query: rawQuery, matchCount: results.length, matches: results });
}

function seedBatchQueriedSymbols(
  rawQueries: readonly string[],
  facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[],
  sharedEmitted: Set<string>,
): void {
  for (const query of rawQueries) {
    const segments = query.split('.').filter(Boolean);
    if (segments.length !== 1) continue;
    const rootSymbol = segments[0];
    if (!rootSymbol) continue;
    for (const [, record] of facadeEntries) {
      const packed = record.symbols[rootSymbol];
      if (!packed) continue;
      const sym = unpackSymbol(rootSymbol, packed);
      sharedEmitted.add(`${sym.fileId}\0${sym.localName}`);
    }
  }
}

function mapBatchResolvedSymbols(
  items: readonly unknown[],
  transform: (sym: ResolvedSymbol) => ResolvedSymbol,
): readonly unknown[] {
  return items.map((item) => {
    if (
      item === null ||
      typeof item !== 'object' ||
      !Array.isArray((item as { readonly matches?: unknown }).matches) ||
      typeof (item as { readonly wgsl?: unknown }).wgsl === 'string'
    ) {
      return item;
    }
    const rec = item as { readonly matches: readonly ResolvedSymbol[] };
    return { ...rec, matches: rec.matches.map(transform) };
  });
}

function buildBatchPayload(
  queryCount: number,
  results: readonly unknown[],
  omittedRelatedCount: number,
  omittedDocs: boolean,
): Record<string, unknown> {
  return {
    batch: true,
    queryCount,
    ...(omittedRelatedCount > 0 ? { omittedRelatedCount } : {}),
    ...(omittedDocs ? { omittedDocs: true } : {}),
    ...(omittedRelatedCount > 0 || omittedDocs ? { note: BATCH_OMISSION_HINT } : {}),
    results,
  };
}

function batchWithinBudget(payload: Record<string, unknown>): boolean {
  const formattedLen = formatApiInspectOutput(payload).length;
  if (formattedLen > BATCH_CONCISE_TARGET_CHARS) return false;
  const jsonLen = JSON.stringify({
    ok: true,
    command: 'api',
    value: payload,
    artifacts: [],
  }).length;
  return jsonLen <= BATCH_JSON_TARGET_CHARS;
}

function transformBatchRelatedTypes(
  results: readonly unknown[],
  transform: (rel: string) => string,
): { readonly results: readonly unknown[]; readonly shrank: boolean } {
  let shrank = false;
  const nextResults = mapBatchResolvedSymbols(results, (sym) => {
    if (!sym.relatedTypes || sym.relatedTypes.length === 0) return sym;
    const next = sym.relatedTypes.map((rel) => {
      const updated = transform(rel);
      if (updated.length < rel.length) shrank = true;
      return updated;
    });
    return { ...sym, relatedTypes: next };
  });
  return { results: nextResults, shrank };
}

function transformBatchDeclarations(
  results: readonly unknown[],
  transform: (decl: string) => string,
): { readonly results: readonly unknown[]; readonly shrank: boolean } {
  let shrank = false;
  const nextResults = mapBatchResolvedSymbols(results, (sym) => {
    const updated = transform(sym.declaration);
    if (updated.length < sym.declaration.length) shrank = true;
    return { ...sym, declaration: updated };
  });
  return { results: nextResults, shrank };
}

interface RelatedTypeDropTarget {
  readonly itemIdx: number;
  readonly matchIdx: number;
  readonly relIdx: number;
  readonly len: number;
}

function findLargestRelatedTypeDrop(
  results: readonly unknown[],
): RelatedTypeDropTarget | undefined {
  let dropIndex: RelatedTypeDropTarget | undefined;
  for (let itemIdx = 0; itemIdx < results.length; itemIdx++) {
    const item = results[itemIdx] as {
      readonly matches?: readonly ResolvedSymbol[];
      readonly wgsl?: unknown;
    } | null;
    if (
      !item ||
      typeof item !== 'object' ||
      !Array.isArray(item.matches) ||
      typeof item.wgsl === 'string'
    )
      continue;
    for (let matchIdx = 0; matchIdx < item.matches.length; matchIdx++) {
      const rels = item.matches[matchIdx]?.relatedTypes;
      if (!rels || rels.length === 0) continue;
      for (let relIdx = 0; relIdx < rels.length; relIdx++) {
        const len = rels[relIdx]?.length ?? 0;
        if (!dropIndex || len >= dropIndex.len) {
          dropIndex = { itemIdx, matchIdx, relIdx, len };
        }
      }
    }
  }
  return dropIndex;
}

function removeBatchRelatedType(
  results: readonly unknown[],
  target: RelatedTypeDropTarget,
): readonly unknown[] {
  return results.map((item, i) => {
    if (i !== target.itemIdx) return item;
    const rec = item as { readonly matches: readonly ResolvedSymbol[] };
    return {
      ...rec,
      matches: rec.matches.map((m, mi) => {
        if (mi !== target.matchIdx || !m.relatedTypes) return m;
        const next = m.relatedTypes.filter((_, ri) => ri !== target.relIdx);
        const { relatedTypes: _prev, ...rest } = m;
        return next.length > 0 ? { ...rest, relatedTypes: next } : rest;
      }),
    };
  });
}

function compactBatchResultsForBudget(
  queryCount: number,
  initialResults: readonly unknown[],
): Record<string, unknown> {
  let results = initialResults;
  let omittedRelatedCount = 0;
  let omittedDocs = false;

  const currentPayload = () =>
    buildBatchPayload(queryCount, results, omittedRelatedCount, omittedDocs);
  if (batchWithinBudget(currentPayload())) return currentPayload();

  // Stage 1: Condense multi-line JSDoc in secondary related types.
  const stage1 = transformBatchRelatedTypes(results, condenseMultiLineJsDoc);
  results = stage1.results;
  if (stage1.shrank) omittedDocs = true;
  if (batchWithinBudget(currentPayload())) return currentPayload();

  // Stage 2: Condense multi-line JSDoc in primary declarations.
  const stage2 = transformBatchDeclarations(results, condenseMultiLineJsDoc);
  results = stage2.results;
  if (stage2.shrank) omittedDocs = true;
  if (batchWithinBudget(currentPayload())) return currentPayload();

  // Stage 3: Strip JSDoc from secondary related types.
  const stage3 = transformBatchRelatedTypes(results, stripJsDocComments);
  results = stage3.results;
  if (stage3.shrank) omittedDocs = true;
  if (batchWithinBudget(currentPayload())) return currentPayload();

  // Stage 4: Progressively drop secondary related types from largest/last until within budget.
  for (;;) {
    const target = findLargestRelatedTypeDrop(results);
    if (!target) break;
    results = removeBatchRelatedType(results, target);
    omittedRelatedCount += 1;
    if (batchWithinBudget(currentPayload())) return currentPayload();
  }

  // Stage 5: Strip remaining JSDoc/field docs from primary declarations (keeps 100% of fields/types/defaults).
  const stage5 = transformBatchDeclarations(results, (decl) =>
    stripComponentFieldDocs(stripJsDocComments(decl)),
  );
  results = stage5.results;
  if (stage5.shrank) omittedDocs = true;
  if (batchWithinBudget(currentPayload())) return currentPayload();

  // Stage 6: Pack Component and flat interface field lines cleanly without dropping any field or default.
  for (const width of [110, 0]) {
    results = mapBatchResolvedSymbols(results, (sym) => {
      const { alsoExportedFrom: _extra, ...rest } = sym;
      return {
        ...rest,
        declaration: packDeclarationWhitespace(sym.declaration, width),
      };
    });
    if (batchWithinBudget(currentPayload())) return currentPayload();
  }

  return currentPayload();
}

export async function querySymbolsFromIndex(
  rawQuery: string,
  facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[],
  explicitFacade: boolean,
  includeValues: boolean,
  store: IndexStore,
  enginePkgPath: string,
  includeDocs = false,
  expand = false,
): Promise<CommandResult<unknown>> {
  const textCache = new TextCache(includeDocs, expand);
  const defaultsCtx = createComponentDefaultsContext(store);
  let cachedWgsl: readonly WgslContractEntry[] | undefined;
  const getWgslContracts = (): readonly WgslContractEntry[] => {
    cachedWgsl ??= loadWgslContracts(enginePkgPath);
    return cachedWgsl;
  };
  const flushDefaults = (): void => {
    if (Object.keys(defaultsCtx.extracted).length > 0) {
      store.onComponentDefaultsExtracted?.(defaultsCtx.extracted);
    }
  };
  const rawQueries = rawQuery
    .split(',')
    .map((q) => q.trim())
    .filter(Boolean);
  if (rawQueries.length <= 1) {
    const res = await queryExactFromIndex(
      rawQueries[0] ?? '',
      facadeEntries,
      explicitFacade,
      includeValues,
      store,
      textCache,
      getWgslContracts,
      undefined,
      DEFAULT_RELATED_OPTIONS,
      includeDocs,
      defaultsCtx,
      expand,
    );
    flushDefaults();
    return res;
  }
  const sharedEmitted = new Set<string>();
  seedBatchQueriedSymbols(rawQueries, facadeEntries, sharedEmitted);
  const relatedOptions = expand ? DEFAULT_RELATED_OPTIONS : CONCISE_BATCH_RELATED_OPTIONS;
  const batchResults: unknown[] = [];
  for (const q of rawQueries) {
    const res = await queryExactFromIndex(
      q,
      facadeEntries,
      explicitFacade,
      includeValues,
      store,
      textCache,
      getWgslContracts,
      sharedEmitted,
      relatedOptions,
      includeDocs,
      defaultsCtx,
      expand,
    );
    batchResults.push(res.ok ? res.value : { query: q, error: res.error });
  }
  flushDefaults();
  if (expand) {
    return completeCommand({
      batch: true,
      queryCount: rawQueries.length,
      expanded: true,
      results: batchResults,
    });
  }
  return completeCommand(compactBatchResultsForBudget(rawQueries.length, batchResults));
}
