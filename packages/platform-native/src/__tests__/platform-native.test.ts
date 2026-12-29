import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { NativeBridge } from '../native-bridge.js';
import { createNativePlatform } from '../platform.js';
import {
  createNativeFileStore,
  createNativePackageFetcher,
  createNativePreferenceStorage,
  createNativeRecordStore,
  nativePackageUrl,
} from '../player-storage.js';
import { createV8HostSpi, type V8HostGlobals } from '../v8-host-spi.js';
import {
  createNativeV8BuildDefaults,
  createNativeV8UnicodeRegexPlugin,
  createNativeV8WorkerPlugins,
  createNativeV8ZeroNodePlugin,
  DEFAULT_ZERO_WASM_STUBS,
} from '../vite.js';
import { NativeWorkerPool } from '../worker-pool.js';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..');

function createTestV8HostGlobals(options?: {
  readonly dataStore?: Map<string, Uint8Array>;
  readonly assetStore?: Map<string, Uint8Array>;
  readonly spawnedTargets?: string[];
  readonly nowMs?: () => number;
}): V8HostGlobals {
  const dataStore = options?.dataStore ?? new Map<string, Uint8Array>();
  const assetStore = options?.assetStore ?? new Map<string, Uint8Array>();
  const spawnedTargets = options?.spawnedTargets ?? [];
  return {
    __forgeaxNative: {
      abiVersion: 1,
      abiHash: 1n,
      runtimeVersion: () => 'v8-host-test',
      nagaCallJson: () => '{}',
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
      ioReadAsset: (p: string) => assetStore.get(p) ?? new Uint8Array(0),
      ioAssetExists: (p: string) => assetStore.has(p),
      ioReadData: (p: string) => {
        const v = dataStore.get(p);
        if (!v) throw new Error('missing');
        return v;
      },
      ioWriteDataAtomic: (p: string, b: Uint8Array) => {
        dataStore.set(p, new Uint8Array(b));
      },
      ioDeleteData: (p: string) => dataStore.delete(p),
      ioListDataJson: (relDir: string) => {
        const prefix = relDir ? `${relDir.replace(/\/+$/, '')}/` : '';
        const names = new Set<string>();
        for (const key of dataStore.keys()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          const slash = rest.indexOf('/');
          names.add(slash === -1 ? rest : rest.slice(0, slash));
        }
        return JSON.stringify([...names].sort());
      },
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
      nowMs: options?.nowMs ?? (() => 123.5),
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
}

describe('@forgeax/engine-platform-native contracts', () => {
  it('enforces zero node:* imports in platform-native runtime core (only vite.ts may import node:*)', () => {
    const collectRuntimeFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__tests__') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectRuntimeFiles(full));
        } else if (entry.name.endsWith('.ts') && !(dir === srcDir && entry.name === 'vite.ts')) {
          files.push(full);
        }
      }
      return files;
    };
    const coreFiles = collectRuntimeFiles(srcDir);
    expect(coreFiles.length).toBeGreaterThanOrEqual(10);
    for (const file of coreFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text, `Unexpected node:* import in ${file}`).not.toMatch(/from\s+['"]node:/);
    }
  });

  it('keeps observed hardware separate from worker scheduling defaults', () => {
    const globals = createTestV8HostGlobals({ dataStore: new Map(), assetStore: new Map() });
    expect(createV8HostSpi(globals).observedLogicalCores).toBeUndefined();
    const withFacts = (observedLogicalCores: number, memoryGiB: number) =>
      createV8HostSpi({
        ...globals,
        __forgeaxHost: { ...globals.__forgeaxHost, observedLogicalCores, memoryGiB },
      });
    expect(withFacts(0, 0).memoryGiB).toBeUndefined();
    expect(withFacts(0, 0).observedLogicalCores).toBeUndefined();
    expect(withFacts(8, 3.5)).toMatchObject({ observedLogicalCores: 8, memoryGiB: 3.5 });
  });

  it('admits the Android display clock only with a cancellable frame source', () => {
    const globals = createTestV8HostGlobals();
    const requestAnimationFrame = vi.fn(() => 0);
    const cancelAnimationFrame = vi.fn();
    const android = {
      ...globals,
      __forgeaxHost: { ...globals.__forgeaxHost, platform: 'android' as const },
      requestAnimationFrame,
    };
    expect(createV8HostSpi(android).displayClock).toBeUndefined();
    expect(createV8HostSpi({ ...android, cancelAnimationFrame }).displayClock).toEqual({
      requestAnimationFrame,
      cancelAnimationFrame,
    });
    for (const platform of ['ios', 'linux', 'win32', 'darwin'] as const) {
      expect(
        createV8HostSpi({
          ...android,
          cancelAnimationFrame,
          __forgeaxHost: { ...android.__forgeaxHost, platform },
        }).displayClock,
      ).toBeUndefined();
    }
  });

  it('supports native record, file, preference, and package storage without global emulation', async () => {
    const dataStore = new Map<string, Uint8Array>();
    const assetStore = new Map<string, Uint8Array>([
      ['config.json', new TextEncoder().encode('{"ok":true}')],
    ]);
    const spi = createV8HostSpi(createTestV8HostGlobals({ dataStore, assetStore }));

    const signal = new AbortController().signal;
    const records = createNativeRecordStore(spi, 'records');
    (await records.replace('slot0', new Uint8Array([10, 20, 30, 40]), signal)).unwrap();
    expect(Array.from((await records.read('slot0', signal)).unwrap() ?? [])).toEqual([
      10, 20, 30, 40,
    ]);
    (await records.remove('slot0', signal)).unwrap();
    expect((await records.read('slot0', signal)).unwrap()).toBeUndefined();

    const files = createNativeFileStore(spi, 'blobs');
    const writer = (await files.beginWrite(4, signal)).unwrap();
    (await writer.append(new Uint8Array([1, 2, 3, 4]), signal)).unwrap();
    const ref = (await writer.commit(signal)).unwrap();
    const reader = (await files.openRead(ref, signal)).unwrap();
    const out = new Uint8Array(4);
    expect((await reader.readAt(0, out, signal)).unwrap()).toBe(4);
    expect(Array.from(out)).toEqual([1, 2, 3, 4]);
    (await reader.close()).unwrap();

    const prefs = createNativePreferenceStorage(spi, 'prefs.json');
    await prefs.write('{"theme":"dark"}');
    expect(await prefs.read()).toBe('{"theme":"dark"}');

    const fetcher = createNativePackageFetcher(spi);
    const resp = await fetcher(`${nativePackageUrl}config.json`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true });
  });

  it('runs bounded workers, NativeBridge mocks, and clean start/teardown/restart without global pollution', async () => {
    const spawnedTargets: string[] = [];
    let clockMs = 100;
    const spi = createV8HostSpi(
      createTestV8HostGlobals({
        spawnedTargets,
        nowMs: () => clockMs,
      }),
    );

    const globalsBefore = new Set(Object.getOwnPropertyNames(globalThis));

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
      pool.terminateAll();
      expect(pool.activeCount).toBe(0);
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
      if (prevLocation === undefined) {
        delete (globalThis as { location?: unknown }).location;
      } else {
        (globalThis as { location?: unknown }).location = prevLocation;
      }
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

    // Clean start -> suspend/resume -> teardown -> restart on the same SPI
    const display = {
      width: 1080,
      height: 2400,
      pixelRatio: 3,
      safeArea: { x: 0, y: 40, width: 1080, height: 2320 },
      drawingWidth: 1080,
      drawingHeight: 2400,
    };
    const first = createNativePlatform({ spi, initialDisplay: display });
    const firstEvents: string[] = [];
    first.subscribe((ev) => firstEvents.push(ev.kind));
    expect(first.now().unwrap()).toBe(100);
    first.pushEvent({ kind: 'visibility', visible: false });
    expect(first.visible()).toBe(false);
    expect(firstEvents).toEqual(['visibility']);
    first.dispose();
    expect(first.now().ok).toBe(false);
    first.pushEvent({ kind: 'visibility', visible: true });
    expect(firstEvents).toEqual(['visibility']);

    clockMs = 150;
    const restarted = createNativePlatform({ spi, initialDisplay: display });
    expect(restarted.visible()).toBe(true);
    expect(restarted.now().unwrap()).toBe(150);
    restarted.dispose();

    const globalsAfter = new Set(Object.getOwnPropertyNames(globalThis));
    expect([...globalsAfter].filter((k) => !globalsBefore.has(k))).toEqual([]);
  });

  it('adapts NativeBridge forgeax.http plugin into spi.httpRequest with base64 body and finalUrl', async () => {
    const bridgeInvoke = vi.fn(async () => ({
      ok: true,
      valueJson: JSON.stringify({
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyBase64: 'PGh0bWw+T0s8L2h0bWw+',
        url: 'https://docs.example.test/final',
      }),
    }));
    const spi = createV8HostSpi({
      __forgeaxNative: {} as never,
      __v8Serialize: () => new Uint8Array(),
      __v8Deserialize: () => undefined,
      __forgeaxHost: {
        platform: 'ios',
        arch: 'arm64',
        hardwareConcurrency: 6,
        nowMs: () => 0,
        getRandomValues: (t) => t,
        spawnWorker: () => ({}) as never,
        bridgeHasPlugin: (plugin) => plugin === 'forgeax.http',
        bridgeInvoke,
      },
    });

    expect(typeof spi.httpRequest).toBe('function');
    if (!spi.httpRequest) throw new Error('expected spi.httpRequest');
    const resp = await spi.httpRequest({ url: 'https://docs.example.test/terms', method: 'GET' });
    expect(bridgeInvoke).toHaveBeenCalledWith(
      'forgeax.http',
      'request',
      JSON.stringify({ url: 'https://docs.example.test/terms', method: 'GET' }),
      undefined,
    );
    expect(resp.status).toBe(200);
    expect(resp.finalUrl).toBe('https://docs.example.test/final');
    expect(new TextDecoder().decode(resp.body)).toBe('<html>OK</html>');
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

  it('stubs Rapier 3D WASM loader modules, omits retired 2D/web-compat aliases, and provides V8 Vite build helpers', () => {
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
    expect(() => plugin.resolveId?.call(ctx, 'node:fs', 'a.ts')).toThrow(/Forbidden node:\*/);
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
    // Retired D45 2D physics and D33 web-compat aliases must not resolve.
    expect(plugin.resolveId?.call(ctx, '@forgeax/engine-physics-rapier2d/wasm-runtime')).toBeNull();
    expect(plugin.resolveId?.call(ctx, '@forgeax/engine/physics-rapier2d')).toBeNull();
    expect(plugin.resolveId?.call(ctx, '@forgeax/engine-platform-native/web-compat')).toBeNull();

    const regexPlugin = createNativeV8UnicodeRegexPlugin();
    const lowered = regexPlugin.transform?.(
      'const re = /\\p{Script=Han}|\\p{L}|\\p{Cc}|\\p{Cf}/gu;',
      'src/app.ts',
    );
    expect(lowered?.code).toContain('[\\u4e00-\\u9fff]');
    expect(lowered?.code).not.toContain('\\p{');
    expect(regexPlugin.transform?.('body { color: red; }', 'src/app.css')).toBeNull();

    expect(createNativeV8WorkerPlugins({ engineRoot: fakeEngineRoot })).toHaveLength(2);
    const defaults = createNativeV8BuildDefaults({
      outDir: '/tmp/out',
      input: '/tmp/entry.ts',
    });
    expect(defaults.reportCompressedSize).toBe(false);
    expect(defaults.cssCodeSplit).toBe(false);
  });
});
