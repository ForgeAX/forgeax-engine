import type {
  MaterialCookProgramContext,
  MaterialProgramAddress,
  ShaderCompilerProfile,
} from '@forgeax/engine-types';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type {
  MaterialShaderSelection,
  MaterialShaderSelectionResult,
  MaterialShaderTemplate,
  MaterialShaderTemplateProgram,
  ShaderProgramCompilation,
} from './program-template.js';

const CACHE_SCHEMA_VERSION = 'forgeax-composed-variant-cache/1';
const DEFAULT_DB_NAME = 'forgeax-shader-variant-cache-v1';
const DEFAULT_STORE_NAME = 'composed-variants';
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

export interface ComposedVariantCacheKey {
  readonly engineShaderCacheVersion: string;
  readonly backend: string;
  readonly templateContentHash: string;
  readonly variantFeatureKey: string;
}

export interface CachedComposedVariantPayload {
  readonly available: boolean;
  readonly program?: MaterialShaderTemplateProgram;
  readonly rasterCoverage?: MaterialShaderSelectionResult['rasterCoverage'];
  readonly inlineReflection?: true;
  readonly programCompilation?: ShaderProgramCompilation;
}

export interface StoredComposedVariantRecord {
  readonly storageKey: string;
  readonly engineShaderCacheVersion: string;
  readonly backend: string;
  readonly templateContentHash: string;
  readonly variantFeatureKey: string;
  readonly payload: CachedComposedVariantPayload;
  readonly byteSize: number;
  readonly updatedAt: number;
}

export interface ComposedVariantCacheInspection {
  readonly persistentBackend: 'indexeddb' | 'memory-only';
  readonly hydrated: boolean;
  readonly entries: number;
  readonly bytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly hits: number;
  readonly persistentHits: number;
  readonly misses: number;
  readonly writes: number;
  readonly evictions: number;
}

export interface IdbRequestLike<T = unknown> {
  result: T;
  error: unknown;
  onsuccess: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface IdbObjectStoreLike {
  getAll(): IdbRequestLike<unknown[]>;
  put(value: StoredComposedVariantRecord): IdbRequestLike<unknown>;
  delete(key: string): IdbRequestLike<unknown>;
  clear(): IdbRequestLike<unknown>;
}

export interface IdbTransactionLike {
  oncomplete: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onabort: ((event: unknown) => void) | null;
  objectStore(name: string): IdbObjectStoreLike;
}

export interface IdbDatabaseLike {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options?: { readonly keyPath?: string }): unknown;
  transaction(
    storeNames: string | readonly string[],
    mode?: 'readonly' | 'readwrite',
  ): IdbTransactionLike;
  close(): void;
}

export interface IdbOpenRequestLike extends IdbRequestLike<IdbDatabaseLike> {
  onupgradeneeded: ((event: unknown) => void) | null;
  onblocked?: ((event: unknown) => void) | null;
}

export interface IdbFactoryLike {
  open(name: string, version?: number): IdbOpenRequestLike;
}

export interface RuntimeComposedVariantCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly dbName?: string;
  readonly storeName?: string;
  readonly indexedDB?: IdbFactoryLike | null;
  readonly cacheVersionOverride?: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, item]) => `${JSON.stringify(k)}:${canonicalJson(item)}`)
    .join(',')}}`;
}

function sha256Hex(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

export function deriveEngineShaderCacheVersion(
  profile: ShaderCompilerProfile,
  override?: string,
): string {
  if (override !== undefined && override.length > 0) return override;
  return `${CACHE_SCHEMA_VERSION}:${sha256Hex(canonicalJson(profile)).slice(0, 24)}`;
}

export function computeMaterialTemplateContentHash(template: MaterialShaderTemplate): string {
  const { values: _runtimeValues, ...contract } = template.material as unknown as Record<
    string,
    unknown
  >;
  return sha256Hex(
    canonicalJson({
      contract,
      engineSources: template.sources.engine,
      projectSources: template.sources.project,
    }),
  );
}

export function buildComposedVariantFeatureKey(
  request: MaterialShaderSelection,
  address: MaterialProgramAddress,
): { readonly backend: string; readonly variantFeatureKey: string } {
  const ctx = request.context as MaterialCookProgramContext & { readonly backend?: string };
  const backend =
    typeof ctx.backend === 'string' && ctx.backend.length > 0 ? ctx.backend : 'webgpu';
  const { backend: _backend, ...featureContext } = ctx as unknown as Record<string, unknown>;
  const variantFeatureKey = canonicalJson({
    address,
    pass: request.pass,
    vertexColor: request.vertexColorAvailable === true,
    context: featureContext,
  });
  return { backend, variantFeatureKey };
}

export function formatComposedVariantStorageKey(key: ComposedVariantCacheKey): string {
  return `${key.engineShaderCacheVersion}|${key.backend}|${key.templateContentHash}|${key.variantFeatureKey}`;
}

function estimatePayloadBytes(storageKey: string, payload: CachedComposedVariantPayload): number {
  const compEntry = payload.programCompilation?.manifestEntry;
  const wgslChars =
    (payload.program?.wgsl.length ?? 0) +
    (compEntry?.wgsl.length ?? 0) +
    (compEntry?.bindings.length ?? 0);
  const abiChars =
    (payload.program?.abi === undefined ? 0 : JSON.stringify(payload.program.abi).length) +
    (payload.programCompilation?.receipt === undefined
      ? 0
      : JSON.stringify(payload.programCompilation.receipt).length);
  return (storageKey.length + wgslChars + abiChars + 128) * 2;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hasValidRecordIdentity(rec: Partial<StoredComposedVariantRecord>): boolean {
  return (
    typeof rec.storageKey === 'string' &&
    typeof rec.engineShaderCacheVersion === 'string' &&
    typeof rec.backend === 'string' &&
    typeof rec.templateContentHash === 'string' &&
    typeof rec.variantFeatureKey === 'string'
  );
}

function isValidCachedMaterialProgram(program: unknown): boolean {
  if (program === null || typeof program !== 'object') return false;
  return typeof (program as { readonly wgsl?: unknown }).wgsl === 'string';
}

function isValidCachedProgramCompilation(comp: unknown): boolean {
  if (comp === null || typeof comp !== 'object') return false;
  const entry = (comp as { readonly manifestEntry?: unknown }).manifestEntry;
  if (entry === null || typeof entry !== 'object') return false;
  const typed = entry as { readonly wgsl?: unknown; readonly bindings?: unknown };
  return typeof typed.wgsl === 'string' && typeof typed.bindings === 'string';
}

function isValidCachedPayload(payload: unknown): payload is CachedComposedVariantPayload {
  if (payload === null || typeof payload !== 'object') return false;
  const typed = payload as Partial<CachedComposedVariantPayload>;
  if (typeof typed.available !== 'boolean') return false;
  if (!typed.available) return true;
  return (
    isValidCachedMaterialProgram(typed.program) ||
    isValidCachedProgramCompilation(typed.programCompilation)
  );
}

function isValidStoredRecord(candidate: unknown): candidate is StoredComposedVariantRecord {
  if (candidate === null || typeof candidate !== 'object') return false;
  const rec = candidate as Partial<StoredComposedVariantRecord>;
  if (!hasValidRecordIdentity(rec)) return false;
  if (!isFiniteNonNegativeNumber(rec.byteSize)) return false;
  if (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt)) return false;
  return isValidCachedPayload(rec.payload);
}

function resolveDefaultIdbFactory(
  explicit: IdbFactoryLike | null | undefined,
): IdbFactoryLike | undefined {
  if (explicit === null) return undefined;
  if (explicit !== undefined) return explicit;
  try {
    const candidate = (globalThis as { readonly indexedDB?: unknown }).indexedDB;
    if (candidate !== null && typeof candidate === 'object' && 'open' in candidate) {
      return candidate as IdbFactoryLike;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface MemoryEntry {
  record: StoredComposedVariantRecord;
  fromPersistent: boolean;
}

export class RuntimeComposedVariantCache {
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #dbName: string;
  readonly #storeName: string;
  readonly #cacheVersionOverride: string | undefined;
  #idbFactory: IdbFactoryLike | undefined;
  #dbPromise: Promise<IdbDatabaseLike | undefined> | undefined;
  #hydratePromise: Promise<void> | undefined;
  #pendingWriteChain: Promise<void> = Promise.resolve();
  readonly #entries = new Map<string, MemoryEntry>();
  #totalBytes = 0;
  #clock = 0;
  #hydrated = false;
  #hits = 0;
  #persistentHits = 0;
  #misses = 0;
  #writes = 0;
  #evictions = 0;

  constructor(options?: RuntimeComposedVariantCacheOptions) {
    this.#maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.#maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_MAX_BYTES);
    this.#dbName = options?.dbName ?? DEFAULT_DB_NAME;
    this.#storeName = options?.storeName ?? DEFAULT_STORE_NAME;
    this.#cacheVersionOverride = options?.cacheVersionOverride;
    this.#idbFactory = resolveDefaultIdbFactory(options?.indexedDB);
  }

  cacheVersionFor(profile: ShaderCompilerProfile): string {
    return deriveEngineShaderCacheVersion(profile, this.#cacheVersionOverride);
  }

  inspect(): ComposedVariantCacheInspection {
    return {
      persistentBackend: this.#idbFactory === undefined ? 'memory-only' : 'indexeddb',
      hydrated: this.#hydrated,
      entries: this.#entries.size,
      bytes: this.#totalBytes,
      maxEntries: this.#maxEntries,
      maxBytes: this.#maxBytes,
      hits: this.#hits,
      persistentHits: this.#persistentHits,
      misses: this.#misses,
      writes: this.#writes,
      evictions: this.#evictions,
    };
  }

  hydrate(): Promise<void> {
    if (this.#hydratePromise !== undefined) return this.#hydratePromise;
    this.#hydratePromise = this.#performHydrate();
    return this.#hydratePromise;
  }

  flush(): Promise<void> {
    return this.#pendingWriteChain;
  }

  get(key: ComposedVariantCacheKey): CachedComposedVariantPayload | undefined {
    const storageKey = formatComposedVariantStorageKey(key);
    const existing = this.#entries.get(storageKey);
    if (existing === undefined) {
      this.#misses++;
      return undefined;
    }
    this.#hits++;
    if (existing.fromPersistent) this.#persistentHits++;
    this.#touchEntry(storageKey, existing);
    return existing.record.payload;
  }

  set(key: ComposedVariantCacheKey, payload: CachedComposedVariantPayload): void {
    const storageKey = formatComposedVariantStorageKey(key);
    const byteSize = estimatePayloadBytes(storageKey, payload);
    if (byteSize > this.#maxBytes) return;
    const record: StoredComposedVariantRecord = {
      storageKey,
      ...key,
      payload,
      byteSize,
      updatedAt: ++this.#clock + Date.now() * 1000,
    };
    const evictedKeys = this.#insertMemoryRecord(record, false);
    this.#writes++;
    this.#enqueuePersistentSync([record], evictedKeys);
  }

  #touchEntry(storageKey: string, entry: MemoryEntry): void {
    this.#entries.delete(storageKey);
    entry.record = {
      ...entry.record,
      updatedAt: ++this.#clock + Date.now() * 1000,
    };
    this.#entries.set(storageKey, entry);
  }

  #insertMemoryRecord(record: StoredComposedVariantRecord, fromPersistent: boolean): string[] {
    const prev = this.#entries.get(record.storageKey);
    if (prev !== undefined) {
      this.#totalBytes -= prev.record.byteSize;
      this.#entries.delete(record.storageKey);
    }
    this.#entries.set(record.storageKey, { record, fromPersistent });
    this.#totalBytes += record.byteSize;
    const evicted: string[] = [];
    while (this.#entries.size > this.#maxEntries || this.#totalBytes > this.#maxBytes) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#entries.get(oldestKey);
      this.#entries.delete(oldestKey);
      if (oldest !== undefined) this.#totalBytes -= oldest.record.byteSize;
      this.#evictions++;
      if (oldestKey !== record.storageKey) evicted.push(oldestKey);
    }
    return evicted;
  }

  async #openDb(): Promise<IdbDatabaseLike | undefined> {
    if (this.#idbFactory === undefined) return undefined;
    if (this.#dbPromise !== undefined) return this.#dbPromise;
    const factory = this.#idbFactory;
    this.#dbPromise = new Promise<IdbDatabaseLike | undefined>((resolve) => {
      try {
        const req = factory.open(this.#dbName, 1);
        req.onupgradeneeded = () => {
          try {
            if (!req.result.objectStoreNames.contains(this.#storeName)) {
              req.result.createObjectStore(this.#storeName, { keyPath: 'storageKey' });
            }
          } catch {
            this.#idbFactory = undefined;
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          this.#idbFactory = undefined;
          resolve(undefined);
        };
        if ('onblocked' in req) {
          req.onblocked = () => resolve(undefined);
        }
      } catch {
        this.#idbFactory = undefined;
        resolve(undefined);
      }
    });
    return this.#dbPromise;
  }

  async #performHydrate(): Promise<void> {
    const db = await this.#openDb();
    if (db === undefined) {
      this.#hydrated = true;
      return;
    }
    const rows = await new Promise<unknown[]>((resolve) => {
      try {
        const tx = db.transaction(this.#storeName, 'readonly');
        const req = tx.objectStore(this.#storeName).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
        tx.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
      } catch {
        this.#idbFactory = undefined;
        resolve([]);
      }
    });
    const valid = rows.filter(isValidStoredRecord).sort((a, b) => a.updatedAt - b.updatedAt);
    const staleKeys: string[] = [];
    for (const record of valid) {
      if (record.byteSize > this.#maxBytes || this.#entries.has(record.storageKey)) continue;
      staleKeys.push(...this.#insertMemoryRecord(record, true));
    }
    this.#hydrated = true;
    if (staleKeys.length > 0) this.#enqueuePersistentSync([], staleKeys);
  }

  #enqueuePersistentSync(
    puts: readonly StoredComposedVariantRecord[],
    deletes: readonly string[],
  ): void {
    if (this.#idbFactory === undefined || (puts.length === 0 && deletes.length === 0)) return;
    this.#pendingWriteChain = this.#pendingWriteChain.then(async () => {
      const db = await this.#openDb();
      if (db === undefined) return;
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(this.#storeName, 'readwrite');
          const store = tx.objectStore(this.#storeName);
          for (const key of deletes) store.delete(key);
          for (const rec of puts) store.put(rec);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          this.#idbFactory = undefined;
          resolve();
        }
      });
    });
  }
}
