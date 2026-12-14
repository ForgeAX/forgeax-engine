import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  createNativePlatform,
  createV8HostSpi,
  NativeBridge,
  NativeWorkerPool,
  type V8HostGlobals,
} from '../index.js';
import { createNodeHostSpi } from '../node-host-spi.js';
import { createNativeV8ZeroNodePlugin, DEFAULT_ZERO_WASM_STUBS } from '../vite.js';
import {
  createNativeIndexedDB,
  createNativeOpfsStorage,
  installNativeGlobals,
  NativeLocalStorage,
} from '../web-compat.js';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('@forgeax/engine-platform-native Phase 1b contracts', () => {
  it('enforces zero node:* imports in platform-native runtime core (only node-host-spi.ts and vite.ts may import node:*)', () => {
    const collectRuntimeFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__tests__') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectRuntimeFiles(full));
        } else if (
          entry.name.endsWith('.ts') &&
          !(dir === srcDir && (entry.name === 'node-host-spi.ts' || entry.name === 'vite.ts'))
        ) {
          files.push(full);
        }
      }
      return files;
    };
    const coreFiles = collectRuntimeFiles(srcDir);
    expect(coreFiles.length).toBeGreaterThan(10);
    for (const file of coreFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text, `Unexpected node:* import in ${file}`).not.toMatch(/from\s+['"]node:/);
    }
  });

  it('persists lossless binary TypedArrays in IndexedDB, localStorage, and OPFS via NodeHostSpi', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forgeax-platform-native-'));
    try {
      const assets = join(dir, 'assets');
      const data = join(dir, 'data');
      const spi = createNodeHostSpi({ assetRoot: assets, dataRoot: data });

      // localStorage
      const ls = new NativeLocalStorage(spi);
      ls.setItem('theme', 'dark');
      expect(ls.getItem('theme')).toBe('dark');
      expect(new NativeLocalStorage(spi).getItem('theme')).toBe('dark');

      // Binary IndexedDB round-trip (FNA L2 cache envelope with Float32Array + Uint8Array)
      const idb = createNativeIndexedDB(spi);
      type OpenedDb = NonNullable<ReturnType<typeof idb.open>['result']>;
      const db = await new Promise<OpenedDb>((resolve, reject) => {
        const req = idb.open('sample-cache', 1);
        req.onupgradeneeded = () => {
          req.result?.createObjectStore('meshes');
        };
        req.onsuccess = () => {
          if (req.result) resolve(req.result);
          else reject(new Error('IndexedDB open produced empty result'));
        };
        req.onerror = () => reject(req.error);
      });

      const envelope = {
        id: 'chunk_l2',
        verts: new Float32Array([1.25, -2.5, 3.75]),
        raw: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      };
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('meshes', 'readwrite');
        const req = tx.objectStore('meshes').put(envelope, 'chunk_l2');
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });

      const loaded = await new Promise<typeof envelope>((resolve, reject) => {
        const tx = db.transaction('meshes', 'readonly');
        const req = tx.objectStore('meshes').get('chunk_l2');
        req.onsuccess = () => resolve(req.result as typeof envelope);
        req.onerror = () => reject(req.error);
      });
      expect(loaded.verts).toBeInstanceOf(Float32Array);
      expect(Array.from(loaded.verts)).toEqual([1.25, -2.5, 3.75]);
      expect(Array.from(loaded.raw)).toEqual([0xde, 0xad, 0xbe, 0xef]);

      // OPFS write + read
      const opfs = createNativeOpfsStorage(spi);
      const root = await opfs.getDirectory();
      const fh = await root.getFileHandle('slot0.bin', { create: true });
      const w = await fh.createWritable();
      await w.write(new Uint8Array([1, 2, 3, 4]));
      await w.close();
      const f = await fh.getFile();
      expect(Array.from(new Uint8Array(await f.arrayBuffer()))).toEqual([1, 2, 3, 4]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs identical upper layer on V8HostSpi with zero rework, bounded workers, and NativeBridge mocks', async () => {
    const store = new Map<string, Uint8Array>();
    const spawnedTargets: string[] = [];
    const fakeGlobals: V8HostGlobals = {
      __forgeaxNative: {
        abiVersion: 1,
        abiHash: 1n,
        runtimeVersion: () => 'v8-host-test',
        runtimeFeaturesJson: () => '{}',
        canvas2dCreate: () => 0n,
        canvas2dDispose: () => {},
        canvas2dFlushCommands: () => 0n,
        canvas2dMeasureText: () => 0,
        canvas2dGetImageData: () => new Uint8Array(0),
        canvas2dPutImageData: () => {},
        canvas2dEncodePngDataUrl: () => '',
        codecDecodeImageRgba: () => new Uint8Array(0),
        codecTranscodeKtx2Sync: () => new Uint8Array(0),
        codecUnpackNativeKtx2Sync: () => new Uint8Array(0),
        codecZstdDecompressSync: () => new Uint8Array(0),
        codecDecodeMeshoptSync: () => new Uint8Array(0),
        codecDecodeDracoSync: () => new Uint8Array(0),
        extLoadLibrary: () => '',
        extListJson: () => '[]',
        extHas: () => false,
        extInvoke: () => new Uint8Array(0),
        extUnregister: () => false,
        ioReadAsset: (p: string) => store.get(`asset:${p}`) ?? new Uint8Array(0),
        ioAssetExists: (p: string) => store.has(`asset:${p}`),
        ioReadData: (p: string) => {
          const v = store.get(`data:${p}`);
          if (!v) throw new Error('missing');
          return v;
        },
        ioWriteDataAtomic: (p: string, b: Uint8Array) => {
          store.set(`data:${p}`, new Uint8Array(b));
        },
        ioDeleteData: (p: string) => store.delete(`data:${p}`),
        ioListDataJson: () => '[]',
        physicsCreateWorld: () => 1n,
        physicsDisposeWorld: () => {},
        physicsExecBatchFxp1: () => new Uint8Array(0),
        physicsQueryFxp1: () => new Uint8Array(0),
        physicsSnapshot: () => new Uint8Array(0),
        physicsRestore: () => true,
        physicsCapabilitiesJson: () => '{}',
        ioGzipCompress: (b: Uint8Array) => new Uint8Array(gzipSync(b)),
        ioGzipDecompress: (b: Uint8Array) => new Uint8Array(gunzipSync(b)),
      },
      __v8Serialize: (v) => new Uint8Array(serialize(v)),
      __v8Deserialize: (b) => deserialize(b),
      __forgeaxHost: {
        platform: 'android',
        arch: 'arm64',
        hardwareConcurrency: 4,
        nowMs: () => 123.5,
        getRandomValues: (t) => t.fill(7),
        spawnWorker: (sourceOrPath) => {
          spawnedTargets.push(sourceOrPath);
          return {
            postMessage: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            terminate: () => {},
          };
        },
      },
    };
    store.set('asset:config.json', new TextEncoder().encode('{"ok":true}'));

    const spi = createV8HostSpi(fakeGlobals);
    const target: Record<string, unknown> = {};
    const installed = installNativeGlobals({ spi, maxWorkers: 2, target });

    // Local asset fetch via SPI
    const fetchFn = target.fetch as (url: string) => Promise<Response>;
    const resp = await fetchFn('./config.json');
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true });

    // Bounded Worker pool rejects > maxWorkers, rewrites bundle/ VFS paths, and normalizes error events
    const prevLocation = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { origin: 'https://app.local' };
    try {
      const pool = new NativeWorkerPool(spi, { maxWorkers: 2 });
      const w1 = pool.spawn('https://app.local/assets/workers/sample-worker.mjs');
      const w2 = pool.spawn('b.js');
      expect(spawnedTargets[0]).toBe('assets/workers/sample-worker.mjs');
      expect(() => pool.spawn('c.js')).toThrow(/capacity reached/);
      w1.terminate();
      const w3 = pool.spawn('c.js');
      expect(pool.activeCount).toBe(2);
      w2.terminate();
      w3.terminate();

      let emittedErr: { message?: string; preventDefault?: () => void } | undefined;
      const vfsTargets: string[] = [];
      let triggerErr: ((ev: { message?: string }) => void) | undefined;
      const vfsSpi: typeof spi = {
        ...spi,
        assetExists: (rel) => rel === 'bundle/workers/proc.mjs',
        spawnWorker: (src) => {
          vfsTargets.push(src);
          return {
            postMessage() {},
            addEventListener(type, cb) {
              if (type === 'error') triggerErr = cb;
            },
            removeEventListener() {},
            terminate() {},
          };
        },
      };
      const vfsPool = new NativeWorkerPool(vfsSpi, { maxWorkers: 2 });
      const vw = vfsPool.spawn('file:///app/dist-v8-native/workers/proc.mjs?v=1');
      expect(vfsTargets[0]).toBe('bundle/workers/proc.mjs');
      vw.addEventListener('error', (ev) => {
        emittedErr = ev as { message?: string; preventDefault?: () => void };
        emittedErr.preventDefault?.();
      });
      triggerErr?.({ message: 'boom' });
      expect(emittedErr?.message).toBe('boom');
      expect(typeof emittedErr?.preventDefault).toBe('function');
      vw.terminate();
    } finally {
      (globalThis as { location?: unknown }).location = prevLocation;
    }

    // NativeBridge mock + structured Result
    const bridge = new NativeBridge(spi.bridge);
    const missing = await bridge.invoke('iap', 'buy');
    expect(missing.ok).toBe(false);
    bridge.registerMock('iap', (method, payload) => ({ method, payload, status: 'purchased' }));
    expect(bridge.hasPlugin('iap')).toBe(true);
    const bought = await bridge.invoke<{ status: string }>('iap', 'buy', { sku: 'gold_100' });
    expect(bought.ok).toBe(true);
    if (bought.ok) expect(bought.value.status).toBe('purchased');

    // Platform lifecycle
    const plat = createNativePlatform({
      spi,
      initialDisplay: {
        width: 1080,
        height: 2400,
        pixelRatio: 3,
        safeArea: { x: 0, y: 40, width: 1080, height: 2320 },
        drawingWidth: 1080,
        drawingHeight: 2400,
      },
    });
    const events: string[] = [];
    plat.subscribe((ev) => events.push(ev.kind));
    plat.pushEvent({ kind: 'visibility', visible: false });
    expect(plat.visible()).toBe(false);
    expect(events).toEqual(['visibility']);
    plat.dispose();
    installed.dispose();
  });

  it('routes meshoptimizer/decoder and Three.js meshopt decoder specifiers to the native MeshoptDecoder shim', () => {
    const fakeEngineRoot = join(tmpdir(), 'forgeax-engine-root');
    const plugin = createNativeV8ZeroNodePlugin({ engineRoot: fakeEngineRoot });
    const expected = join(
      fakeEngineRoot,
      'packages/three/dist/addons/libs/meshopt_decoder.module.mjs',
    );
    const ctx = {
      error(msg: string): never {
        throw new Error(msg);
      },
      emitFile(): string {
        return '';
      },
    };

    expect(plugin.resolveId?.call(ctx, 'three/addons/libs/meshopt_decoder.module.js')).toBe(
      expected,
    );
    expect(plugin.resolveId?.call(ctx, 'three/examples/jsm/libs/meshopt_decoder.module.js')).toBe(
      expected,
    );
    expect(plugin.resolveId?.call(ctx, 'meshoptimizer/decoder')).toBe(expected);
    expect(plugin.resolveId?.call(ctx, 'meshoptimizer/meshopt_decoder.mjs')).toBe(expected);
    expect(plugin.resolveId?.call(ctx, 'meshoptimizer/meshopt_decoder.module.js')).toBe(expected);
    expect(plugin.resolveId?.call(ctx, 'meshoptimizer/simplifier')).toBeNull();
  });

  it('stubs Rapier 3D and 2D WASM loader modules in DEFAULT_ZERO_WASM_STUBS for Zero-WASM V8 Host bundles', () => {
    const fakeEngineRoot = join(tmpdir(), 'forgeax-engine-root');
    const plugin = createNativeV8ZeroNodePlugin({ engineRoot: fakeEngineRoot });
    const ctx = {
      error(msg: string): never {
        throw new Error(msg);
      },
      emitFile(): string {
        return '';
      },
    };
    for (const stub of [
      '../pkg/rapier-native.mjs',
      '../pkg/rapier.mjs',
      '../pkg/rapier-simd.mjs',
    ]) {
      expect(DEFAULT_ZERO_WASM_STUBS).toContain(stub);
      const resolved = plugin.resolveId?.call(ctx, stub);
      expect(resolved).toBe(`\0zero-wasm-stub:${stub}`);
      const loaded = plugin.load?.(resolved as string);
      expect(loaded).toContain('WASM fallback disabled in Zero-Node V8 Host');
    }
    expect(plugin.resolveId?.call(ctx, '@forgeax/engine-physics-rapier3d/wasm-runtime')).toBe(
      join(fakeEngineRoot, 'packages/physics-rapier3d/dist/native.mjs'),
    );
    expect(plugin.resolveId?.call(ctx, '@forgeax/engine-physics-rapier2d/wasm-runtime')).toBe(
      join(fakeEngineRoot, 'packages/physics-rapier2d/dist/native.mjs'),
    );
  });
});
