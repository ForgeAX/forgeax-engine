// Phase 1 transitional Node.js implementation of `NativeHostSpi`.
// Isolated in its own subpath (`@forgeax/engine-platform-native/node-spi`) so the core
// `@forgeax/engine-platform-native` bundle remains 100% free of `node:*` imports.
import { webcrypto } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { deserialize, serialize } from 'node:v8';
import { Worker as NodeWorker } from 'node:worker_threads';
import { gunzipSync, gzipSync } from 'node:zlib';
import { err } from '@forgeax/engine-types';
import type {
  NativeBridgeTransport,
  NativeHostSpi,
  NativeOsPlatform,
  NativeWorkerHandle,
  NativeWorkerSpawnOptions,
} from './spi.js';

export interface NodeHostSpiOptions {
  readonly assetRoot: string;
  readonly dataRoot: string;
  readonly platform?: NativeOsPlatform;
  readonly arch?: 'arm64' | 'x64';
  readonly bridge?: NativeBridgeTransport;
}

function safeJoin(root: string, relPath: string): string {
  const base = resolve(root);
  const target = resolve(base, relPath.replace(/^\/+/, ''));
  if (target !== base && !target.startsWith(`${base}/`) && !target.startsWith(`${base}\\`)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return target;
}

function detectPlatform(): NativeOsPlatform {
  const p = process.platform;
  if (p === 'darwin' || p === 'win32' || p === 'linux' || p === 'android') return p;
  return 'linux';
}

export function createNodeHostSpi(options: NodeHostSpiOptions): NativeHostSpi {
  const assetRoot = resolve(options.assetRoot);
  const dataRoot = resolve(options.dataRoot);
  mkdirSync(dataRoot, { recursive: true });

  const bridge: NativeBridgeTransport = options.bridge ?? {
    hasPlugin: () => false,
    async invoke(plugin, method) {
      return err({
        code: 'bridge-plugin-unavailable',
        plugin,
        method,
        message: `No NativeBridge transport registered for "${plugin}.${method}"`,
      });
    },
    subscribe: () => () => {},
  };

  return {
    hostKind: 'node',
    platform: options.platform ?? detectPlatform(),
    arch: options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64'),
    hardwareConcurrency: Math.max(2, cpus().length),

    readAsset(relPath: string): Uint8Array {
      const full = safeJoin(assetRoot, relPath);
      const buf = readFileSync(full);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },

    assetExists(relPath: string): boolean {
      try {
        return existsSync(safeJoin(assetRoot, relPath));
      } catch {
        return false;
      }
    },

    readData(relPath: string): Uint8Array | null {
      const full = safeJoin(dataRoot, relPath);
      if (!existsSync(full)) return null;
      const buf = readFileSync(full);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },

    writeDataAtomic(relPath: string, bytes: Uint8Array): void {
      const full = safeJoin(dataRoot, relPath);
      mkdirSync(dirname(full), { recursive: true });
      const tmp = join(dirname(full), `.${process.pid}.${Date.now()}.tmp`);
      writeFileSync(tmp, bytes);
      renameSync(tmp, full);
    },

    deleteData(relPath: string): boolean {
      const full = safeJoin(dataRoot, relPath);
      if (!existsSync(full)) return false;
      rmSync(full, { recursive: true, force: true });
      return true;
    },

    listData(relDir: string): string[] {
      const full = safeJoin(dataRoot, relDir);
      if (!existsSync(full)) return [];
      return readdirSync(full)
        .filter((name) => !name.startsWith('.'))
        .sort();
    },

    serialize(value: unknown): Uint8Array {
      const buf = serialize(value);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },

    deserialize(bytes: Uint8Array): unknown {
      return deserialize(bytes);
    },

    gzipCompress(bytes: Uint8Array): Uint8Array {
      const buf = gzipSync(bytes);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },

    gzipDecompress(bytes: Uint8Array): Uint8Array {
      const buf = gunzipSync(bytes);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },

    nowMs(): number {
      return performance.now();
    },

    getRandomValues(target: Uint8Array): Uint8Array {
      return webcrypto.getRandomValues(target);
    },

    spawnWorker(
      scriptPathOrBlobSource: string,
      isBlobSource: boolean,
      _opts?: NativeWorkerSpawnOptions,
    ): NativeWorkerHandle {
      const worker = new NodeWorker(
        isBlobSource ? scriptPathOrBlobSource : safeJoin(assetRoot, scriptPathOrBlobSource),
        { eval: isBlobSource },
      );
      const listenerMap = new Map<
        (ev: { data?: unknown; message?: string }) => void,
        (...args: unknown[]) => void
      >();
      return {
        postMessage(message, transfer) {
          worker.postMessage(
            message,
            transfer as unknown as import('node:worker_threads').TransferListItem[],
          );
        },
        addEventListener(type, listener) {
          const wrapped =
            type === 'message'
              ? (data: unknown) => listener({ data })
              : (error: unknown) =>
                  listener({ message: error instanceof Error ? error.message : String(error) });
          listenerMap.set(listener, wrapped);
          worker.on(type, wrapped);
        },
        removeEventListener(type, listener) {
          const wrapped = listenerMap.get(listener);
          if (wrapped) {
            worker.off(type, wrapped);
            listenerMap.delete(listener);
          }
        },
        terminate() {
          void worker.terminate();
        },
      };
    },

    bridge,
  };
}
