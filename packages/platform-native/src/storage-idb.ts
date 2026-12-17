// Lossless binary IndexedDB & localStorage implementation backed exclusively by NativeHostSpi.
// Uses `spi.serialize` / `spi.deserialize` so ArrayBuffer, TypedArray, Map, Set, and FNA L2
// binary envelopes persist identically across NodeHostSpi (Phase 1) and V8HostSpi (Phase 2).
import type { NativeHostSpi } from './spi.js';

function encodeKeyFile(key: unknown): string {
  const raw = typeof key === 'string' ? `s:${key}` : `j:${JSON.stringify(key)}`;
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  return `${safe}_${(hash >>> 0).toString(16)}.v8bin`;
}

export class NativeLocalStorage {
  private readonly filePath: string;
  private cache: Map<string, string>;

  constructor(
    private readonly spi: NativeHostSpi,
    filePath = 'kv/local-storage.v8bin',
  ) {
    this.filePath = filePath;
    this.cache = this.load();
  }

  private load(): Map<string, string> {
    const raw = this.spi.readData(this.filePath);
    if (!raw || raw.byteLength === 0) return new Map();
    try {
      const decoded = this.spi.deserialize(raw);
      if (decoded instanceof Map) return decoded as Map<string, string>;
      if (decoded && typeof decoded === 'object') {
        return new Map(Object.entries(decoded as Record<string, string>));
      }
    } catch {
      // Corrupt KV resets cleanly.
    }
    return new Map();
  }

  private flush(): void {
    this.spi.writeDataAtomic(this.filePath, this.spi.serialize(this.cache));
  }

  get length(): number {
    return this.cache.size;
  }

  key(index: number): string | null {
    const keys = [...this.cache.keys()];
    return keys[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.cache.get(String(key)) ?? null;
  }

  setItem(key: string, value: string): void {
    this.cache.set(String(key), String(value));
    this.flush();
  }

  removeItem(key: string): void {
    if (this.cache.delete(String(key))) {
      this.flush();
    }
  }

  clear(): void {
    this.cache.clear();
    this.flush();
  }
}

interface MiniIdbRequest<T = unknown> {
  result: T | undefined;
  error: Error | null;
  readyState: 'pending' | 'done';
  onsuccess: ((ev: { target: MiniIdbRequest<T> }) => void) | null;
  onerror: ((ev: { target: MiniIdbRequest<T> }) => void) | null;
  onupgradeneeded?: ((ev: { target: MiniIdbRequest<T> }) => void) | null;
}

function makeRequest<T>(work: () => T): MiniIdbRequest<T> {
  const req: MiniIdbRequest<T> = {
    result: undefined,
    error: null,
    readyState: 'pending',
    onsuccess: null,
    onerror: null,
  };
  queueMicrotask(() => {
    try {
      req.result = work();
      req.readyState = 'done';
      req.onsuccess?.({ target: req });
    } catch (e) {
      req.error = e instanceof Error ? e : new Error(String(e));
      req.readyState = 'done';
      req.onerror?.({ target: req });
    }
  });
  return req;
}

class NativeIdbObjectStore {
  constructor(
    private readonly spi: NativeHostSpi,
    private readonly dir: string,
  ) {}

  put(value: unknown, key?: unknown): MiniIdbRequest<unknown> {
    return makeRequest<unknown>(() => {
      const k =
        key ?? (value as { id?: unknown; key?: unknown })?.id ?? (value as { key?: unknown })?.key;
      if (k === undefined) throw new Error('IndexedDB put requires explicit key or value.id/key');
      const payload = this.spi.serialize({ key: k, value });
      this.spi.writeDataAtomic(`${this.dir}/${encodeKeyFile(k)}`, payload);
      return k;
    });
  }

  add(value: unknown, key?: unknown): MiniIdbRequest<unknown> {
    return this.put(value, key);
  }

  get(key: unknown): MiniIdbRequest<unknown> {
    return makeRequest(() => {
      const raw = this.spi.readData(`${this.dir}/${encodeKeyFile(key)}`);
      if (!raw) return undefined;
      const entry = this.spi.deserialize(raw) as { key: unknown; value: unknown };
      return entry.value;
    });
  }

  delete(key: unknown): MiniIdbRequest<void> {
    return makeRequest(() => {
      this.spi.deleteData(`${this.dir}/${encodeKeyFile(key)}`);
    });
  }

  clear(): MiniIdbRequest<void> {
    return makeRequest(() => {
      for (const file of this.spi.listData(this.dir)) {
        this.spi.deleteData(`${this.dir}/${file}`);
      }
    });
  }

  getAllKeys(): MiniIdbRequest<unknown[]> {
    return makeRequest(() => {
      const keys: unknown[] = [];
      for (const file of this.spi.listData(this.dir)) {
        const raw = this.spi.readData(`${this.dir}/${file}`);
        if (!raw) continue;
        try {
          const entry = this.spi.deserialize(raw) as { key: unknown };
          keys.push(entry.key);
        } catch {
          // Skip corrupt record
        }
      }
      return keys;
    });
  }
}

class NativeIdbTransaction {
  oncomplete: (() => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(
    private readonly spi: NativeHostSpi,
    private readonly dbName: string,
  ) {
    queueMicrotask(() => {
      queueMicrotask(() => {
        this.oncomplete?.();
      });
    });
  }

  objectStore(name: string): NativeIdbObjectStore {
    return new NativeIdbObjectStore(this.spi, `idb/${this.dbName}/${name}`);
  }
}

class NativeIdbDatabase {
  private readonly stores = new Set<string>();

  constructor(
    private readonly spi: NativeHostSpi,
    readonly name: string,
    readonly version: number,
  ) {
    for (const existing of spi.listData(`idb/${name}`)) {
      this.stores.add(existing);
    }
  }

  get objectStoreNames(): { contains(name: string): boolean; length: number } {
    return {
      contains: (name: string) => this.stores.has(name),
      length: this.stores.size,
    };
  }

  createObjectStore(name: string): NativeIdbObjectStore {
    this.stores.add(name);
    return new NativeIdbObjectStore(this.spi, `idb/${this.name}/${name}`);
  }

  transaction(_storeNames: string | string[], _mode?: string): NativeIdbTransaction {
    return new NativeIdbTransaction(this.spi, this.name);
  }

  close(): void {}
}

export function createNativeIndexedDB(spi: NativeHostSpi) {
  const metaPath = (name: string) => `idb/${name}/_meta.v8bin`;
  return {
    open(name: string, version = 1): MiniIdbRequest<NativeIdbDatabase> {
      const req: MiniIdbRequest<NativeIdbDatabase> = {
        result: undefined,
        error: null,
        readyState: 'pending',
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => {
        try {
          const prevRaw = spi.readData(metaPath(name));
          const prevVersion = prevRaw
            ? ((spi.deserialize(prevRaw) as { version?: number }).version ?? 0)
            : 0;
          const db = new NativeIdbDatabase(spi, name, Math.max(version, prevVersion || 1));
          req.result = db;
          if (prevVersion < version) {
            req.onupgradeneeded?.({ target: req });
            spi.writeDataAtomic(metaPath(name), spi.serialize({ version }));
          }
          req.readyState = 'done';
          req.onsuccess?.({ target: req });
        } catch (e) {
          req.error = e instanceof Error ? e : new Error(String(e));
          req.readyState = 'done';
          req.onerror?.({ target: req });
        }
      });
      return req;
    },
    deleteDatabase(name: string): MiniIdbRequest<void> {
      return makeRequest(() => {
        spi.deleteData(`idb/${name}`);
      });
    },
  };
}
