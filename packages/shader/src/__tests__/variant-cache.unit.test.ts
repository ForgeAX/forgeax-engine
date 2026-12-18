import type { MaterialCookProgramContext, ShaderCompilerProfile } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  type IdbDatabaseLike,
  type IdbFactoryLike,
  type IdbObjectStoreLike,
  type IdbOpenRequestLike,
  type IdbRequestLike,
  type IdbTransactionLike,
  type MaterialShaderSelection,
  type MaterialShaderTemplate,
  ok,
  RuntimeComposedVariantCache,
  type ShaderProgramCompiler,
  ShaderRegistry,
  type StoredComposedVariantRecord,
} from '../index.js';

const PROFILE_V1: ShaderCompilerProfile = {
  id: 'forgeax-material-wgsl-v1',
  language: 'wgsl',
  profileVersion: '1.0.0',
  adapterVersion: '1.0.0',
  compilerVersion: '0.23.0',
  nagaVersion: '30.0.1',
};

const PROFILE_V2: ShaderCompilerProfile = {
  ...PROFILE_V1,
  compilerVersion: '0.24.0',
};

function makeContext(overrides?: Partial<MaterialCookProgramContext>): MaterialCookProgramContext {
  return {
    backend: 'webgl2',
    capability: 'uniform-fallback',
    pipeline: 'forward',
    geometry: 'mesh',
    pass: 'forward',
    profile: 'forgeax-material-wgsl-v1',
    toolchain: 'naga-oil',
    instrumentation: 'none',
    ...overrides,
  } as MaterialCookProgramContext;
}

function makeTemplate(
  wgslBody = 'fn evaluate_surface() -> vec4f { return vec4f(1.0); }',
  values: Readonly<Record<string, unknown>> = { roughness: 0.5 },
  staticSwitches?: Readonly<Record<string, boolean>>,
): MaterialShaderTemplate {
  return {
    guid: '01900000-0000-7000-8000-000000000099',
    material: {
      passes: [{ name: 'Forward', program: { module: 'forgeax_material::standard' } }],
      parameters: [{ name: 'roughness', type: 'f32' }],
      values,
      ...(staticSwitches === undefined ? {} : { staticSwitches }),
    } as unknown as MaterialShaderTemplate['material'],
    sources: {
      engine: { 'forgeax_material::standard': '#define_import_path forgeax_material::standard' },
      project: { 'game::custom_surface': `#define_import_path game::custom_surface\n${wgslBody}` },
    },
  };
}

/** Deterministic in-memory mock implementing the browser IndexedDB async event model. */
function createMockIdbFactory(options?: { readonly failOnOpen?: boolean }): {
  readonly factory: IdbFactoryLike;
  readonly dumpKeys: () => string[];
} {
  const stores = new Map<string, Map<string, StoredComposedVariantRecord>>();

  const schedule = (fn: () => void) => {
    queueMicrotask(fn);
  };

  const makeReq = <T>(compute: () => T): IdbRequestLike<T> => {
    const req: IdbRequestLike<T> = {
      result: undefined as unknown as T,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    schedule(() => {
      try {
        req.result = compute();
        req.onsuccess?.({});
      } catch (err) {
        req.error = err;
        req.onerror?.({});
      }
    });
    return req;
  };

  const factory: IdbFactoryLike = {
    open(_name: string) {
      const openReq: IdbOpenRequestLike = {
        result: undefined as unknown as IdbDatabaseLike,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      if (options?.failOnOpen) {
        schedule(() => {
          openReq.error = new Error('Private browsing IndexedDB disabled');
          openReq.onerror?.({});
        });
        return openReq;
      }
      const db: IdbDatabaseLike = {
        objectStoreNames: {
          contains: (storeName) => stores.has(storeName),
        },
        createObjectStore(storeName) {
          if (!stores.has(storeName)) stores.set(storeName, new Map());
          return {};
        },
        transaction(storeNames) {
          const targetName = Array.isArray(storeNames) ? (storeNames[0] ?? '') : storeNames;
          const map = stores.get(targetName) ?? new Map<string, StoredComposedVariantRecord>();
          stores.set(targetName, map);
          let pendingOps = 0;
          let finished = false;
          const tx: IdbTransactionLike = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore(): IdbObjectStoreLike {
              const wrapOp = <T>(compute: () => T): IdbRequestLike<T> => {
                pendingOps++;
                const r = makeReq(compute);
                schedule(() => {
                  pendingOps--;
                  if (pendingOps === 0 && !finished) {
                    finished = true;
                    tx.oncomplete?.({});
                  }
                });
                return r;
              };
              return {
                getAll: () => wrapOp(() => [...map.values()].map((v) => structuredClone(v))),
                put: (value) =>
                  wrapOp(() => {
                    map.set(value.storageKey, structuredClone(value));
                    return value.storageKey;
                  }),
                delete: (key) =>
                  wrapOp(() => {
                    map.delete(key);
                    return undefined;
                  }),
                clear: () =>
                  wrapOp(() => {
                    map.clear();
                    return undefined;
                  }),
              };
            },
          };
          schedule(() => {
            if (pendingOps === 0 && !finished) {
              finished = true;
              tx.oncomplete?.({});
            }
          });
          return tx;
        },
        close() {},
      };
      schedule(() => {
        openReq.result = db;
        openReq.onupgradeneeded?.({});
        openReq.onsuccess?.({});
      });
      return openReq;
    },
  };

  return {
    factory,
    dumpKeys: () => {
      const all: string[] = [];
      for (const m of stores.values()) all.push(...m.keys());
      return all;
    },
  };
}

function createCountingCompiler(profile: ShaderCompilerProfile = PROFILE_V1): {
  readonly compiler: ShaderProgramCompiler;
  readonly selectAddressSpy: ReturnType<typeof vi.fn>;
} {
  const selectAddressSpy = vi.fn((req: MaterialShaderSelection, address: string) =>
    ok({
      program: {
        wgsl: `// ${req.context.backend}:${req.context.geometry}:${req.vertexColorAvailable}:${address}\n@vertex fn vs_main() -> @builtin(position) vec4f { return vec4f(0.0); }`,
        entry: 'vs_main',
      },
      rasterCoverage: 'clipping' as const,
    }),
  );
  const compiler: ShaderProgramCompiler = {
    profile,
    compile: () => {
      throw new Error('unused in material template test');
    },
    prepareMaterial: () =>
      ok({
        select: () => {
          throw new Error('use selectAddress');
        },
        selectAddress: selectAddressSpy,
      }),
  };
  return { compiler, selectAddressSpy };
}

describe('RuntimeComposedVariantCache & ShaderRegistry persistent variant caching', () => {
  it('hydrates from IndexedDB across cold -> warm restarts and skips recomposition on warm hit', async () => {
    const idb = createMockIdbFactory();

    // Cold launch: compiles 1x and persists to IndexedDB.
    const cold = createCountingCompiler(PROFILE_V1);
    const coldRegistry = new ShaderRegistry({
      manifestUrl: undefined,
      prepareProgramCompiler: async () => ok(cold.compiler),
      variantCache: { indexedDB: idb.factory },
    });
    const coldPrepared = (
      await coldRegistry.prepareMaterialTemplate(makeTemplate('fn s() {}', { roughness: 0.2 }))
    ).unwrap();
    const request: MaterialShaderSelection = {
      pass: 'Forward',
      context: makeContext({ backend: 'webgl2', geometry: 'mesh' }),
      vertexColorAvailable: false,
    };
    const coldRes = coldPrepared.selectAddress?.(request, 'direct').unwrap();
    expect(coldRes?.program.wgsl).toContain('webgl2:mesh:false:direct');
    expect(cold.selectAddressSpy).toHaveBeenCalledTimes(1);
    await coldRegistry.flushVariantCache();
    expect(idb.dumpKeys()).toHaveLength(1);

    // Warm restart: brand-new ShaderRegistry + brand-new compiler instance, same IndexedDB!
    // Even if runtime uniform values (`roughness: 0.9`) differ, shader contract/sources match -> 0 compiles!
    const warm = createCountingCompiler(PROFILE_V1);
    const warmRegistry = new ShaderRegistry({
      manifestUrl: undefined,
      prepareProgramCompiler: async () => ok(warm.compiler),
      variantCache: { indexedDB: idb.factory },
    });
    const warmPrepared = (
      await warmRegistry.prepareMaterialTemplate(makeTemplate('fn s() {}', { roughness: 0.9 }))
    ).unwrap();
    const warmRes = warmPrepared.selectAddress?.(request, 'direct').unwrap();
    expect(warmRes).toEqual(coldRes);
    expect(warm.selectAddressSpy).toHaveBeenCalledTimes(0);
    expect(warmRegistry.programTemplateInspection().variantCache).toMatchObject({
      persistentBackend: 'indexeddb',
      hydrated: true,
      hits: 1,
      persistentHits: 1,
      misses: 0,
    });
  });

  it('invalidates strictly when cacheVersion, backend, template content, or feature flags change', async () => {
    const idb = createMockIdbFactory();
    const c1 = createCountingCompiler(PROFILE_V1);
    const reg1 = new ShaderRegistry({
      manifestUrl: undefined,
      prepareProgramCompiler: async () => ok(c1.compiler),
      variantCache: { indexedDB: idb.factory },
    });
    const baseTemplate = makeTemplate('fn s_v1() {}');
    const prep1 = (await reg1.prepareMaterialTemplate(baseTemplate)).unwrap();
    const baseReq: MaterialShaderSelection = {
      pass: 'Forward',
      context: makeContext({ backend: 'webgl2', geometry: 'mesh' }),
      vertexColorAvailable: false,
    };
    prep1.selectAddress?.(baseReq, 'direct').unwrap();
    expect(c1.selectAddressSpy).toHaveBeenCalledTimes(1);

    // Same key -> in-memory hit, 0 new calls.
    prep1.selectAddress?.(baseReq, 'direct').unwrap();
    expect(c1.selectAddressSpy).toHaveBeenCalledTimes(1);

    // 1. Feature flag change (skinned / vertexColorAvailable) -> miss & compile.
    prep1
      .selectAddress?.(
        { ...baseReq, context: makeContext({ backend: 'webgl2', geometry: 'skinned' }) },
        'direct',
      )
      .unwrap();
    expect(c1.selectAddressSpy).toHaveBeenCalledTimes(2);

    prep1.selectAddress?.({ ...baseReq, vertexColorAvailable: true }, 'direct').unwrap();
    expect(c1.selectAddressSpy).toHaveBeenCalledTimes(3);

    // 2. Backend change (webgl2 -> webgpu) -> miss & compile.
    prep1
      .selectAddress?.(
        {
          ...baseReq,
          context: makeContext({ backend: 'webgpu', capability: 'storage-buffer' }),
        },
        'direct',
      )
      .unwrap();
    expect(c1.selectAddressSpy).toHaveBeenCalledTimes(4);

    // 3. Template WGSL source content or staticSwitch change -> miss & compile.
    const editedPrep = (
      await reg1.prepareMaterialTemplate(makeTemplate('fn s_v2_edited() {}'))
    ).unwrap();
    editedPrep.selectAddress?.(baseReq, 'direct').unwrap();
    expect(c1.selectAddressSpy).toHaveBeenCalledTimes(5);

    const switchPrep = (
      await reg1.prepareMaterialTemplate(
        makeTemplate('fn s_v1() {}', { roughness: 0.5 }, { clearcoat: true }),
      )
    ).unwrap();
    switchPrep.selectAddress?.(baseReq, 'direct').unwrap();
    expect(c1.selectAddressSpy).toHaveBeenCalledTimes(6);

    await reg1.flushVariantCache();

    // 4. Engine shader cache version change (PROFILE_V2 compilerVersion 0.24.0) -> miss & compile!
    const c2 = createCountingCompiler(PROFILE_V2);
    const reg2 = new ShaderRegistry({
      manifestUrl: undefined,
      prepareProgramCompiler: async () => ok(c2.compiler),
      variantCache: { indexedDB: idb.factory },
    });
    const prep2 = (await reg2.prepareMaterialTemplate(baseTemplate)).unwrap();
    prep2.selectAddress?.(baseReq, 'direct').unwrap();
    expect(c2.selectAddressSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces bounded entry count and byte cap with LRU eviction in memory and IndexedDB', async () => {
    const idb = createMockIdbFactory();
    const cache = new RuntimeComposedVariantCache({
      indexedDB: idb.factory,
      maxEntries: 2,
      maxBytes: 64 * 1024,
    });
    await cache.hydrate();

    const key = (id: string) => ({
      engineShaderCacheVersion: 'v1',
      backend: 'webgl2',
      templateContentHash: id,
      variantFeatureKey: 'forward:mesh',
    });

    cache.set(key('A'), { available: true, program: { wgsl: '// A' } });
    cache.set(key('B'), { available: true, program: { wgsl: '// B' } });
    // Touch A so B becomes least-recently-used.
    expect(cache.get(key('A'))?.program?.wgsl).toBe('// A');
    // Insert C -> evicts B, retains A and C!
    cache.set(key('C'), { available: true, program: { wgsl: '// C' } });
    await cache.flush();

    expect(cache.get(key('B'))).toBeUndefined();
    expect(cache.get(key('A'))?.program?.wgsl).toBe('// A');
    expect(cache.get(key('C'))?.program?.wgsl).toBe('// C');
    expect(cache.inspect().entries).toBe(2);
    expect(cache.inspect().evictions).toBe(1);
    expect(idb.dumpKeys()).toHaveLength(2);
    expect(idb.dumpKeys().some((k) => k.includes('|B|'))).toBe(false);
  });

  it('falls back gracefully to memory-only when IndexedDB is unavailable or blocked', async () => {
    const failingIdb = createMockIdbFactory({ failOnOpen: true });
    const c = createCountingCompiler(PROFILE_V1);
    const reg = new ShaderRegistry({
      manifestUrl: undefined,
      prepareProgramCompiler: async () => ok(c.compiler),
      variantCache: { indexedDB: failingIdb.factory },
    });
    const prep = (await reg.prepareMaterialTemplate(makeTemplate('fn fallback_ok() {}'))).unwrap();
    const req: MaterialShaderSelection = {
      pass: 'Forward',
      context: makeContext(),
      vertexColorAvailable: false,
    };
    expect(prep.selectAddress?.(req, 'direct').ok).toBe(true);
    expect(prep.selectAddress?.(req, 'direct').ok).toBe(true);
    expect(c.selectAddressSpy).toHaveBeenCalledTimes(1);
    expect(reg.programTemplateInspection().variantCache?.persistentBackend).toBe('memory-only');
  });

  it('persists built-in ShaderProgramTemplate variants across restarts and invalidates on defines or source change', async () => {
    const idb = createMockIdbFactory();
    const progTemplate = {
      schemaVersion: 'shader-program-template/1' as const,
      compilerProfile: PROFILE_V1,
      source: '@compute @workgroup_size(1) fn main() {}',
      imports: {},
      axes: ['STORAGE_BUFFER_AVAILABLE'],
    };

    const makeProgCompiler = () => {
      const compileSpy = vi.fn((_tpl, defines: Readonly<Record<string, boolean>>) =>
        ok({
          manifestEntry: {
            hash: `h-${String(defines.STORAGE_BUFFER_AVAILABLE)}`,
            wgsl: `// sb=${String(defines.STORAGE_BUFFER_AVAILABLE)}
@compute @workgroup_size(1) fn main() {}`,
            glsl: '',
            bindings: '[]',
          },
          uvSetCount: 0,
        }),
      );
      const compiler: ShaderProgramCompiler = {
        profile: PROFILE_V1,
        compile: compileSpy,
        prepareMaterial: createCountingCompiler(PROFILE_V1).compiler.prepareMaterial,
      };
      return { compiler, compileSpy };
    };

    // Cold session compiles 1x and persists to IndexedDB.
    const cold = makeProgCompiler();
    const regCold = new ShaderRegistry({
      manifestUrl: undefined,
      prepareProgramCompiler: async () => ok(cold.compiler),
      variantCache: { indexedDB: idb.factory },
    });
    (await regCold.prepareMaterialTemplate(makeTemplate())).unwrap();
    regCold.installProgramTemplate('builtin::test', progTemplate).unwrap();
    const coldOut = regCold
      .resolveProgramTemplate('builtin::test', { STORAGE_BUFFER_AVAILABLE: false })
      .unwrap();
    expect(coldOut.manifestEntry.wgsl).toContain('sb=false');
    expect(cold.compileSpy).toHaveBeenCalledTimes(1);

    // Warm session hydrates from IndexedDB -> 0 WASM compile calls for same template + defines!
    const warm = makeProgCompiler();
    const regWarm = new ShaderRegistry({
      manifestUrl: undefined,
      prepareProgramCompiler: async () => ok(warm.compiler),
      variantCache: { indexedDB: idb.factory },
    });
    (await regWarm.prepareMaterialTemplate(makeTemplate())).unwrap();
    regWarm.installProgramTemplate('builtin::test', progTemplate).unwrap();
    const warmOut = regWarm
      .resolveProgramTemplate('builtin::test', { STORAGE_BUFFER_AVAILABLE: false })
      .unwrap();
    expect(warmOut.manifestEntry.wgsl).toBe(coldOut.manifestEntry.wgsl);
    expect(warm.compileSpy).toHaveBeenCalledTimes(0);

    // Different defines (`STORAGE_BUFFER_AVAILABLE: true`) -> misses and compiles 1x!
    regWarm.resolveProgramTemplate('builtin::test', { STORAGE_BUFFER_AVAILABLE: true }).unwrap();
    expect(warm.compileSpy).toHaveBeenCalledTimes(1);
  });
});
