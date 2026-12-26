import { createRandomUuid } from '@forgeax/engine-types/internal/random-uuid';
import {
  createFileStore,
  createRecordStore,
  type RecordStore,
  requireStorage,
  StorageError,
  type StorageErrorCode,
} from '../index.js';

type Bytes = Uint8Array<ArrayBuffer>;

const wrapRuntimePackCache = (records: RecordStore) => ({
  async read(key: string, signal: AbortSignal) {
    return (await records.read(key, signal)).unwrap();
  },
  async write(key: string, bytes: Bytes, signal: AbortSignal) {
    (await records.replace(key, bytes, signal)).unwrap();
  },
});

export function createIndexedDbTransaction(
  factory: () => IDBFactory | undefined,
  database: string,
  storeName: string,
  durability?: IDBTransactionDurability,
) {
  function open(signal: AbortSignal): Promise<IDBDatabase> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const idb = factory();
      if (!idb) {
        reject(new StorageError('unavailable'));
        return;
      }
      const request = idb.open(database, 1);
      let blocked = false;
      request.onupgradeneeded = () => {
        if (signal.aborted || blocked) request.transaction?.abort();
        else request.result.createObjectStore(storeName);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        blocked = true;
        reject(new StorageError('unavailable'));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (signal.aborted || blocked) {
          db.close();
          reject(signal.reason);
        } else resolve(db);
      };
    });
  }

  return async function transact<T>(
    mode: IDBTransactionMode,
    signal: AbortSignal,
    operation: (store: IDBObjectStore, accept: (value: T) => void) => void,
  ): Promise<T | undefined> {
    const db = await open(signal);
    try {
      signal.throwIfAborted();
      return await new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(
          storeName,
          mode,
          durability === undefined ? undefined : { durability },
        );
        const abort = () => {
          try {
            tx.abort();
          } catch {
            // A committed transaction can still be waiting for its completion event.
          }
        };
        let result: T | undefined;
        signal.addEventListener('abort', abort, { once: true });
        tx.oncomplete = () => {
          signal.removeEventListener('abort', abort);
          resolve(result);
        };
        tx.onabort = () => {
          signal.removeEventListener('abort', abort);
          reject(signal.aborted ? signal.reason : tx.error);
        };
        try {
          operation(tx.objectStore(storeName), (value) => {
            result = value;
          });
        } catch (cause) {
          abort();
          reject(cause);
        }
      });
    } finally {
      db.close();
    }
  };
}

function createIdbRecordStore(
  transact: ReturnType<typeof createIndexedDbTransaction>,
  keyFor: (key: string) => IDBValidKey,
  decode: (value: unknown) => Uint8Array<ArrayBuffer>,
  encode: (bytes: Uint8Array<ArrayBuffer>) => unknown = (bytes) => bytes,
) {
  return createRecordStore({
    async read(key, signal) {
      const value = await transact<unknown>('readonly', signal, (store, accept) => {
        const request = store.get(keyFor(key));
        request.onsuccess = () => accept(request.result);
      });
      return value === undefined ? undefined : decode(value);
    },
    async replace(key, bytes, signal) {
      await transact('readwrite', signal, (store) => store.put(encode(bytes), keyFor(key)));
    },
    async remove(key, signal) {
      await transact('readwrite', signal, (store) => store.delete(keyFor(key)));
    },
  });
}

/** Reads the original JSON strings so old save slots retain their exact storage identity. */
export function createBrowserSaveRecords(factory: () => IDBFactory | undefined, projectId: string) {
  return createIdbRecordStore(
    createIndexedDbTransaction(factory, 'forgeax-game-saves', 'slots', 'strict'),
    (key) => [projectId, key],
    (value) => {
      if (typeof value !== 'string') throw new TypeError('Invalid stored save bytes');
      return new TextEncoder().encode(value);
    },
    (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  );
}

/** Binary records for consumers that own their own versioned namespace. */
export function createBrowserRecordStore(projectId: string, purpose: string) {
  return createIdbRecordStore(
    createIndexedDbTransaction(() => globalThis.indexedDB, 'forgeax-records-v1', 'records'),
    (key) => [projectId, purpose, key],
    (value) => {
      if (!(value instanceof Uint8Array) || !(value.buffer instanceof ArrayBuffer))
        throw new StorageError('io');
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    },
  );
}

const packStoreName = 'packs';
const maxPackEntryBytes = 32 * 1024 * 1024;
const maxPackProjectBytes = 128 * 1024 * 1024;
const maxPackEntries = 128;

interface CachedPack {
  readonly bytes: Blob;
  readonly accessedAt: number;
}

function asCachedPack(value: unknown): CachedPack | undefined {
  return value &&
    typeof value === 'object' &&
    'bytes' in value &&
    value.bytes instanceof Blob &&
    'accessedAt' in value &&
    typeof value.accessedAt === 'number' &&
    Number.isFinite(value.accessedAt)
    ? { bytes: value.bytes, accessedAt: value.accessedAt }
    : undefined;
}

export function createBrowserRuntimePackRecords(projectId: string) {
  const transact = createIndexedDbTransaction(
    () => globalThis.indexedDB,
    `forgeax.runtime-pack-cache.v1:${projectId}`,
    packStoreName,
  );
  return createRecordStore({
    async read(key, signal) {
      const entry = await transact<CachedPack>('readonly', signal, (store, result) => {
        const request = store.get(key);
        request.onsuccess = () => {
          const item = asCachedPack(request.result);
          if (item && item.bytes.size <= maxPackEntryBytes) result(item);
        };
      });
      if (!entry) return;
      signal.throwIfAborted();
      const bytes = new Uint8Array(await entry.bytes.arrayBuffer());
      signal.throwIfAborted();
      void transact('readwrite', signal, (store) => {
        const request = store.get(key);
        request.onsuccess = () => {
          const current = asCachedPack(request.result);
          if (current) store.put({ ...current, accessedAt: Date.now() }, key);
        };
      }).catch(() => {});
      return bytes;
    },
    async replace(key, bytes, signal) {
      signal.throwIfAborted();
      if (bytes.byteLength > maxPackEntryBytes) return;
      const entry: CachedPack = { bytes: new Blob([bytes]), accessedAt: Date.now() };
      await transact('readwrite', signal, (store) => {
        const entries: { key: IDBValidKey; size: number; accessedAt: number }[] = [];
        let total = entry.bytes.size;
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            if (cursor.key !== key) {
              const previous = asCachedPack(cursor.value);
              if (previous) {
                total += previous.bytes.size;
                entries.push({
                  key: cursor.key,
                  size: previous.bytes.size,
                  accessedAt: previous.accessedAt,
                });
              } else cursor.delete();
            }
            cursor.continue();
            return;
          }
          if (total > maxPackProjectBytes || entries.length >= maxPackEntries) {
            entries.sort((left, right) => left.accessedAt - right.accessedAt);
            let retained = entries.length + 1;
            for (const oldest of entries) {
              store.delete(oldest.key);
              total -= oldest.size;
              retained--;
              if (total <= maxPackProjectBytes && retained <= maxPackEntries) break;
            }
          }
          store.put(entry, key);
        };
      });
    },
    async remove(key, signal) {
      await transact('readwrite', signal, (store) => store.delete(key));
    },
  });
}

export const createBrowserRuntimePackCache = (projectId: string) =>
  wrapRuntimePackCache(createBrowserRuntimePackRecords(projectId));

async function removeOpfsEntry(directory: FileSystemDirectoryHandle, id: string): Promise<void> {
  try {
    await directory.removeEntry(id);
  } catch (cause) {
    if (!(cause instanceof DOMException) || cause.name !== 'NotFoundError') throw cause;
  }
}

export function createBrowserFileStore(projectId: string, purpose: string) {
  const directory = async () => {
    const storage = globalThis.navigator?.storage;
    if (typeof storage?.getDirectory !== 'function') throw new StorageError('unavailable');
    return (await storage.getDirectory()).getDirectoryHandle(
      `forgeax-v1-${encodeURIComponent(JSON.stringify([projectId, purpose]))}`,
      { create: true },
    );
  };
  return createFileStore({
    async open(ref) {
      const file = await (await (await directory()).getFileHandle(ref.id)).getFile();
      requireStorage(file.size === ref.byteLength, 'io');
      return {
        async read(offset, target, signal) {
          const bytes = await file.slice(offset, offset + target.byteLength).arrayBuffer();
          signal.throwIfAborted();
          target.set(new Uint8Array(bytes));
          return bytes.byteLength;
        },
        close: async () => {},
      };
    },
    async create(_byteLength, signal) {
      const root = await directory();
      signal.throwIfAborted();
      const id = createRandomUuid();
      const file = await root.getFileHandle(id, { create: true });
      try {
        if (typeof file.createWritable !== 'function') throw new StorageError('unavailable');
        const stream = await file.createWritable();
        return {
          id,
          async append(_offset, bytes, current) {
            current.throwIfAborted();
            await stream.write(bytes);
          },
          async seal(current) {
            current.throwIfAborted();
            await stream.close();
          },
          async discard() {
            try {
              await stream.abort();
            } finally {
              await removeOpfsEntry(root, id);
            }
          },
        };
      } catch (cause) {
        await removeOpfsEntry(root, id);
        throw cause;
      }
    },
    async remove(ref, signal) {
      const root = await directory();
      signal.throwIfAborted();
      await removeOpfsEntry(root, ref.id);
    },
  });
}

type Space = 'saves' | 'cache' | 'files';
type Operation =
  | 'read'
  | 'replace'
  | 'import'
  | 'remove'
  | 'open'
  | 'close'
  | 'begin'
  | 'append'
  | 'commit'
  | 'abort';

interface TauriRequest {
  readonly space: Space;
  readonly operation: Operation;
  readonly key: string;
  readonly nonce?: string;
  readonly size?: number;
  readonly offset?: number;
  readonly length?: number;
  readonly bytes?: Bytes;
}

type Invoke = (
  command: string,
  body: ArrayBuffer,
  options: { headers: Record<string, string> },
) => Promise<ArrayBuffer | number[]>;

const knownErrors = new Set<string>([
  'invalid-input',
  'missing',
  'unavailable',
  'quota',
  'cancelled',
  'closed',
  'io',
  'commit-unknown',
]);

const hostInvoke = (): Invoke | undefined =>
  (globalThis as { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__?.core?.invoke;

const bridgeFailure = (request: TauriRequest, cause?: unknown): StorageError =>
  new StorageError(
    request.operation !== 'read' && request.operation !== 'open' ? 'commit-unknown' : 'unavailable',
    cause,
  );

async function invokeStorage(invoke: Invoke, request: TauriRequest): Promise<Bytes> {
  try {
    const b = request.bytes;
    const body =
      b === undefined
        ? new ArrayBuffer(0)
        : b.byteLength === b.buffer.byteLength
          ? b.buffer
          : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    const output = await invoke('storage_io', body, {
      headers: {
        'x-forgeax-space': request.space,
        'x-forgeax-operation': request.operation,
        'x-forgeax-key': request.key,
        'x-forgeax-nonce': request.nonce ?? '',
        'x-forgeax-size': String(request.size ?? 0),
        'x-forgeax-offset': String(request.offset ?? 0),
        'x-forgeax-length': String(request.length ?? 0),
      },
    });
    return output instanceof ArrayBuffer ? new Uint8Array(output) : Uint8Array.from(output);
  } catch (cause) {
    if (typeof cause === 'string' && knownErrors.has(cause))
      throw new StorageError(cause as StorageErrorCode, cause);
    throw bridgeFailure(request, cause);
  }
}

type Reply = { kind: 'result'; id: string; bytes?: Bytes; code?: StorageErrorCode };

function trackTauriLease(leases: Map<string, TauriRequest>, req: TauriRequest): void {
  if (req.space !== 'files') return;
  const { operation, key, nonce, space } = req;
  if (operation === 'open' && nonce !== undefined)
    leases.set(nonce, { space, operation: 'close', key, nonce });
  else if (operation === 'begin') leases.set(key, { space, operation: 'abort', key });
  else if (operation === 'close' && nonce !== undefined) leases.delete(nonce);
  else if (operation === 'abort' || operation === 'commit') leases.delete(key);
}

export function serveTauriStorage(name: string): () => Promise<void> {
  const invoke = hostInvoke();
  if (invoke === undefined) return async () => {};
  const channel = new BroadcastChannel(name);
  const inflight = new Set<Promise<void>>();
  const leases = new Map<string, TauriRequest>();
  let closed = false;
  channel.onmessage = ({ data }) => {
    if (closed || data?.kind !== 'request' || typeof data.id !== 'string' || !data.request) return;
    const id: string = data.id;
    const request: TauriRequest = data.request;
    const reply = (value: Reply) => {
      if (!closed) channel.postMessage(value);
    };
    const pending = invokeStorage(invoke, request).then(
      (bytes) => {
        trackTauriLease(leases, request);
        reply({ kind: 'result', id, bytes });
      },
      (error: StorageError) => reply({ kind: 'result', id, code: error.code }),
    );
    inflight.add(pending);
    const retire = () => inflight.delete(pending);
    void pending.then(retire, retire);
  };
  return async () => {
    closed = true;
    channel.close();
    await Promise.allSettled(inflight);
    await Promise.allSettled([...leases.values()].map((request) => invokeStorage(invoke, request)));
    leases.clear();
  };
}

function requestFromHost(name: string, request: TauriRequest): Promise<Bytes> {
  const channel = new BroadcastChannel(name);
  const id = createRandomUuid();
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timeout);
      channel.close();
    };
    const timeout = setTimeout(() => {
      finish();
      reject(bridgeFailure(request));
    }, 30_000);
    channel.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (data?.kind !== 'result' || data.id !== id) return;
      finish();
      if (data.bytes !== undefined) resolve(data.bytes);
      else reject(new StorageError(data.code ?? 'io'));
    };
    try {
      channel.postMessage({ kind: 'request', id, request });
    } catch (cause) {
      finish();
      reject(new StorageError('unavailable', cause));
    }
  });
}

function tauriRequest(name: string | undefined) {
  return (request: TauriRequest, signal?: AbortSignal): Promise<Bytes> => {
    signal?.throwIfAborted();
    const invoke = hostInvoke();
    if (invoke !== undefined) return invokeStorage(invoke, request);
    if (name !== undefined) return requestFromHost(name, request);
    return Promise.reject(new StorageError('unavailable'));
  };
}

export function createTauriRecordStore(
  space: 'cache' | 'saves',
  channel?: string,
  legacy?: RecordStore,
): RecordStore {
  const execute = tauriRequest(channel);
  const name = (key: string) =>
    space === 'cache' && key.startsWith('sha256:') ? key.slice(7) : key;
  return createRecordStore({
    async read(key, signal) {
      const record = { space, key: name(key) };
      try {
        return await execute({ ...record, operation: 'read' }, signal);
      } catch (cause) {
        if (!(cause instanceof StorageError) || cause.code !== 'missing') throw cause;
      }
      const bytes = legacy === undefined ? undefined : (await legacy.read(key, signal)).unwrap();
      if (bytes === undefined) return undefined;
      return execute({ ...record, operation: 'import', bytes, nonce: createRandomUuid() }, signal);
    },
    async replace(key, bytes, signal) {
      await execute(
        { space, operation: 'replace', key: name(key), nonce: createRandomUuid(), bytes },
        signal,
      );
    },
    async remove(key, signal) {
      // Clear the historical slot first so a later read cannot import a deliberate deletion.
      if (legacy !== undefined) (await legacy.remove(key, signal)).unwrap();
      await execute({ space, operation: 'remove', key: name(key) }, signal);
    },
  });
}

export const createTauriRuntimePackCache = (channel?: string) =>
  wrapRuntimePackCache(createTauriRecordStore('cache', channel));

const chunkLimit = 8 * 1024 * 1024;

export function createTauriFileStore(channel?: string) {
  const execute = tauriRequest(channel);
  return createFileStore({
    async open(ref, signal) {
      const request = {
        space: 'files' as const,
        key: ref.id,
        size: ref.byteLength,
        nonce: createRandomUuid(),
      };
      await execute({ ...request, operation: 'open' }, signal);
      return {
        async read(offset, target, current) {
          for (let copied = 0; copied < target.byteLength; ) {
            const length = Math.min(chunkLimit, target.byteLength - copied);
            const part = await execute(
              { ...request, operation: 'read', offset: offset + copied, length },
              current,
            );
            if (part.byteLength !== length) throw new StorageError('io');
            current.throwIfAborted();
            target.set(part, copied);
            copied += length;
          }
          return target.byteLength;
        },
        close: () => execute({ ...request, operation: 'close' }).then(() => {}),
      };
    },
    async create(byteLength, signal) {
      const id = createRandomUuid();
      const request = { space: 'files' as const, key: id, size: byteLength };
      await execute({ ...request, operation: 'begin' }, signal);
      return {
        id,
        async append(offset, bytes, current) {
          for (let pos = 0; pos < bytes.byteLength; pos += chunkLimit)
            await execute(
              {
                ...request,
                operation: 'append',
                offset: offset + pos,
                bytes: bytes.subarray(pos, pos + chunkLimit),
              },
              current,
            );
        },
        seal: (current) => execute({ ...request, operation: 'commit' }, current).then(() => {}),
        discard: () => execute({ ...request, operation: 'abort' }).then(() => {}),
      };
    },
    remove: (ref, signal) =>
      execute(
        { space: 'files', key: ref.id, size: ref.byteLength, operation: 'remove' },
        signal,
      ).then(() => {}),
  });
}
