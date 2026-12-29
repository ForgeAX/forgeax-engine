import { ShaderRegistry } from '@forgeax/engine-shader';
import type { MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { kernelErr, ok } from '../errors.js';
import type { ShaderProgramId } from '../handles.js';
import { KernelAssetBridgeCore } from '../host-bridge/asset-bridge-core.js';
import {
  type MaterialCookRasterContextLike,
  type MaterialProjectionLike,
  validateDeviceMaterialSlotForProjection,
} from '../host-bridge/material-admission.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';

function createMockWebGpu4BglKernel(options?: { readonly failLabelSubstring?: string }) {
  let nextId = 1;
  const compiledLabels: string[] = [];
  const compiledCodeById = new Map<number, string>();
  const destroyedShaderIds = new Set<number>();

  const assets = {
    registerShaderProgram: vi.fn((desc: { readonly label?: string; readonly code?: string }) => {
      const label = desc.label ?? '';
      compiledLabels.push(label);
      if (options?.failLabelSubstring !== undefined && label.includes(options.failLabelSubstring)) {
        return kernelErr('shader-compile-failed', `forced compile failure for ${label}`);
      }
      const id = nextId++;
      if (typeof desc.code === 'string') compiledCodeById.set(id, desc.code);
      return ok(id as ShaderProgramId);
    }),
    getShaderProgramCode: (id: number) => compiledCodeById.get(id),
    destroyShaderProgram: vi.fn((id: number) => {
      destroyedShaderIds.add(id);
    }),
    createTexture: vi.fn(() => ok(nextId++)),
    destroyTexture: vi.fn(),
    createSampler: vi.fn(() => ok(nextId++)),
    destroySampler: vi.fn(),
    createBuffer: vi.fn(() => ok(nextId++)),
    writeBuffer: vi.fn(),
    destroyBuffer: vi.fn(),
    createMaterial: vi.fn(() => ok(nextId++)),
    destroyMaterial: vi.fn(),
    createMesh: vi.fn(() => ok(nextId++)),
    destroyMesh: vi.fn(),
    updateMaterialParams: vi.fn(),
  };

  const kernel = {
    backendKind: 'webgpu',
    supportsScene4Bgl: () => true,
    supportsCompute: () => true,
    supportsForwardExtras: () => true,
    supportsCubeArrayDepth: () => true,
    supportsDepth32FloatStencil8: () => true,
    supportsRg11b10ufloatRenderable: () => true,
    float16Filterable: () => true,
    assets,
  } as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0];

  return { kernel, assets, compiledLabels, destroyedShaderIds };
}

describe('P1-3A explicit pass shader resolution & WebGPU 4BGL cold-start', () => {
  it('(a) keeps unused prepass, shadow, GBuffer, card-capture, and Wave-E companion shaders uncompiled on WebGPU 4BGL boot', () => {
    const { kernel, compiledLabels } = createMockWebGpu4BglKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
      headless: true,
    }).unwrap();
    try {
      const baselineCount = compiledLabels.length;

      // Register a full suite of lazy companion shaders (shadow, prepass, screen-shadow,
      // forward GBuffer, deferred GBuffer with temporalVariant, card capture, RT hit eval).
      renderer.registerCustomShader('mat:main', '/* main */', { label: 'test.main' }).unwrap();
      renderer
        .registerCustomShader('mat:shadow', '/* shadow */', {
          colorFormats: [],
          lazy: true,
          label: 'test.companion.shadow',
        })
        .unwrap();
      renderer
        .registerCustomShader('mat:prepass', '/* prepass */', {
          colorFormats: [],
          lazy: true,
          label: 'test.companion.prepass',
        })
        .unwrap();
      renderer
        .registerCustomShader('mat:fss', '/* fss */', {
          lazy: true,
          label: 'test.companion.fss',
        })
        .unwrap();
      renderer
        .registerCustomShader('mat:fgbuf', '/* fgbuf */', {
          lazy: true,
          label: 'test.companion.fgbuf',
        })
        .unwrap();
      const temporalBuilder = vi.fn(() => ({
        code: '/* dgbuf temporal */',
        options: { label: 'test.companion.dgbuf.temporal' },
      }));
      renderer
        .registerCustomShader('mat:dgbuf', '/* dgbuf */', {
          lazy: true,
          label: 'test.companion.dgbuf',
          colorFormats: ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'],
          temporalVariant: { key: 'mat:dgbuf:temporal', build: temporalBuilder },
        })
        .unwrap();
      renderer
        .registerCustomShader('mat:card', '/* card */', {
          lazy: true,
          label: 'test.companion.card',
        })
        .unwrap();
      renderer
        .registerCustomShader('mat:rt-hit', '/* rt-hit */', {
          computeEntryPoint: 'cs_eval_hit_surface',
          layoutFamilyId: 0,
          lazy: true,
          label: 'test.companion.rt-hit',
        })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'custom-surface-mat',
          baseColor: [0.8, 0.8, 0.8, 1],
          alphaMode: 'mask',
          alphaCutoff: 0.5,
          customShaderKey: 'mat:main',
          customShadowShaderKey: 'mat:shadow',
          customDepthPrepassShaderKey: 'mat:prepass',
          customScreenShadowShaderKey: 'mat:fss',
          customGBufferShaderKey: 'mat:fgbuf',
          customDeferredGbufferShaderKey: 'mat:dgbuf',
          customCardCaptureShaderKey: 'mat:card',
          customRtHitEvalShaderKey: 'mat:rt-hit',
        })
        .unwrap();

      // Also register a Wave-E material with shadowCullMode (synthesizes lazy prepass + shadow + deferred + fss)
      // and a masked custom-GBuffer-only material (must NOT eagerly compile built-in shadowMasked/skinnedShadow!).
      renderer
        .ensureMaterial({
          key: 'wave-e-masked',
          baseColor: [0.6, 0.7, 0.8, 1],
          alphaMode: 'mask',
          alphaCutoff: 0.4,
          shadowCullMode: 'front',
          clearcoat: 0.5,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'gbuf-only-masked',
          baseColor: [0.7, 0.7, 0.7, 1],
          alphaMode: 'mask',
          alphaCutoff: 0.5,
          customShaderKey: 'mat:main',
          customGBufferShaderKey: 'mat:fgbuf',
        })
        .unwrap();

      const afterBoot = compiledLabels.slice(baselineCount);
      expect(afterBoot).toContain('test.main');
      expect(afterBoot.some((l) => l.includes('test.companion.'))).toBe(false);
      expect(afterBoot.some((l) => l.includes('default-shadow-caster'))).toBe(false);
      expect(afterBoot.some((l) => l.includes('__wave_e_pre_'))).toBe(false);
      expect(afterBoot.some((l) => l.includes('__wave_e_shd_'))).toBe(false);
      expect(afterBoot.some((l) => l.includes('__wave_e_gbuf_'))).toBe(false);
      expect(afterBoot.some((l) => l.includes('__wave_e_fss_'))).toBe(false);
      expect(temporalBuilder).not.toHaveBeenCalled();

      // Inspecting internal custom queue tables must never trigger compilation via magic getters.
      const internal = renderer as unknown as {
        customShadowQueueList: readonly Record<string, unknown>[];
        customGBufferQueueList: readonly Record<string, unknown>[];
        customDeferredGbufferQueueList: readonly Record<string, unknown>[];
        customCardCaptureQueueList: readonly Record<string, unknown>[];
      };
      const beforeInspect = compiledLabels.length;
      JSON.stringify([
        internal.customShadowQueueList,
        internal.customGBufferQueueList,
        internal.customDeferredGbufferQueueList,
        internal.customCardCaptureQueueList,
      ]);
      expect(compiledLabels.length).toBe(beforeInspect);
    } finally {
      renderer.dispose();
    }
  });

  it('(b) returns undefined + error on failed lazy resolution (never 0) and caches the failure cleanly', () => {
    const { kernel, compiledLabels } = createMockWebGpu4BglKernel({
      failLabelSubstring: 'broken.lazy',
    });
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
      headless: true,
    }).unwrap();
    try {
      renderer
        .registerCustomShader('broken-prepass', '/* invalid wgsl */', {
          colorFormats: [],
          lazy: true,
          label: 'broken.lazy.prepass',
        })
        .unwrap();

      // Not compiled yet on registration; getCustomShaderCode must return undefined.
      expect(compiledLabels.filter((l) => l === 'broken.lazy.prepass')).toHaveLength(0);
      expect(renderer.getCustomShaderCode('broken-prepass')).toBeUndefined();

      // First explicit resolution attempts compile once, fails, and returns undefined (never 0).
      const r1 = renderer.resolveShaderForPass('broken-prepass');
      expect(r1.status).toBe('error');
      expect(r1.shaderId).toBeUndefined();
      expect(r1.error?.code).toBe('shader-compile-failed');
      expect(renderer.getCustomShaderCode('broken-prepass')).toBeUndefined();
      expect(compiledLabels.filter((l) => l === 'broken.lazy.prepass')).toHaveLength(1);

      // Subsequent resolution returns cached error without retrying GPU compile, and `??` falls back cleanly.
      const r2 = renderer.resolveShaderForPass('broken-prepass');
      expect(r2.status).toBe('error');
      expect(r2.shaderId).toBeUndefined();
      expect(r2.shaderId ?? (999 as ShaderProgramId)).toBe(999);
      expect(compiledLabels.filter((l) => l === 'broken.lazy.prepass')).toHaveLength(1);

      // Unregistered key returns explicit 'unavailable' with undefined (never 0).
      const missing = renderer.resolveShaderForPass('does-not-exist');
      expect(missing).toEqual({ status: 'unavailable', shaderId: undefined });
    } finally {
      renderer.dispose();
    }
  });

  it('(c) explicit resolveShaderForPass compiles once on first actual pass use and caches subsequent hits', () => {
    const { kernel, compiledLabels, destroyedShaderIds } = createMockWebGpu4BglKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
      headless: true,
    }).unwrap();
    try {
      const temporalBuilder = vi.fn(() => ({
        code: '/* temporal gbuf */ struct Out { temporal: vec4<f32> };',
        options: { label: 'test.dgbuf.temporal' },
      }));
      renderer
        .registerCustomShader('lazy-dgbuf', '/* dgbuf */', {
          lazy: true,
          label: 'test.dgbuf',
          colorFormats: ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'],
          temporalVariant: { key: 'lazy-dgbuf:temporal', build: temporalBuilder },
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'm-dgbuf',
          baseColor: [0.5, 0.5, 0.5, 1],
          customDeferredGbufferShaderKey: 'lazy-dgbuf',
        })
        .unwrap();

      expect(compiledLabels.filter((l) => l === 'test.dgbuf')).toHaveLength(0);
      expect(compiledLabels.filter((l) => l === 'test.dgbuf.temporal')).toHaveLength(0);
      expect(temporalBuilder).not.toHaveBeenCalled();
      // Pending lazy shaders (including derived temporal variants) must report undefined code
      // until compiled on actual pass demand (never '').
      expect(renderer.getCustomShaderCode('lazy-dgbuf')).toBeUndefined();
      expect(renderer.getCustomShaderCode('lazy-dgbuf:temporal')).toBeUndefined();

      // First actual pass use compiles once.
      const base1 = renderer.resolveShaderForPass('lazy-dgbuf');
      const base2 = renderer.resolveShaderForPass('lazy-dgbuf');
      expect(base1.status).toBe('ready');
      expect(base1.shaderId).toBeGreaterThan(0);
      expect(base2).toEqual(base1);
      expect(renderer.getCustomShaderCode('lazy-dgbuf')).toContain('/* dgbuf */');
      expect(renderer.getCustomShaderCode('lazy-dgbuf:temporal')).toBeUndefined();
      expect(compiledLabels.filter((l) => l === 'test.dgbuf')).toHaveLength(1);

      // Derived temporal variant builds & compiles once only when explicitly resolved.
      const temp1 = renderer.resolveShaderForPass('lazy-dgbuf:temporal');
      const temp2 = renderer.resolveShaderForPass('lazy-dgbuf:temporal');
      expect(temp1.status).toBe('ready');
      expect(temp1.shaderId).toBeGreaterThan(0);
      expect(temp2).toEqual(temp1);
      expect(renderer.getCustomShaderCode('lazy-dgbuf:temporal')).toContain('temporal: vec4<f32>');
      expect(temporalBuilder).toHaveBeenCalledTimes(1);
      expect(compiledLabels.filter((l) => l === 'test.dgbuf.temporal')).toHaveLength(1);

      // Removing base shader cleans up derived lazy temporal program too.
      expect(renderer.removeCustomShader('lazy-dgbuf')).toBe(true);
      expect(base1.shaderId).toBeDefined();
      expect(temp1.shaderId).toBeDefined();
      if (base1.shaderId !== undefined) {
        expect(destroyedShaderIds.has(base1.shaderId)).toBe(true);
      }
      if (temp1.shaderId !== undefined) {
        expect(destroyedShaderIds.has(temp1.shaderId)).toBe(true);
      }
      expect(renderer.resolveShaderForPass('lazy-dgbuf:temporal')).toEqual({
        status: 'unavailable',
        shaderId: undefined,
      });
    } finally {
      renderer.dispose();
    }
  });

  it('(d) path-eligibility pre-filtering skips custom-surface sourceTemplate selectPassProgram on WebGPU 4BGL while preserving built-in source-only templates, WebGL2, and pre-cooked static checks', () => {
    const customSurfaceAsset = {
      surface: { module: 'game::custom_surface' },
      passes: [
        {
          name: 'Forward',
          program: {
            module: 'forgeax::default-standard-pbr',
            moduleSlots: { surface: 'game::custom_surface' },
          },
          renderState: { tags: { LightMode: 'Forward' } },
        },
        {
          name: 'ShadowCaster',
          program: { module: 'forgeax::default-shadow-caster' },
          renderState: { tags: { LightMode: 'ShadowCaster' } },
        },
        {
          name: 'Deferred',
          program: { module: 'forgeax::default-standard-pbr' },
          renderState: { tags: { LightMode: 'Deferred' } },
        },
      ],
    } as unknown as MaterialAsset;

    const builtinSourceOnlyUnlitAsset = {
      passes: [
        {
          name: 'forward',
          program: { module: 'forgeax::default-unlit' },
          renderState: { tags: { LightMode: 'Forward' } },
        },
        {
          name: 'ShadowCaster',
          program: { module: 'forgeax::default-shadow-caster' },
          renderState: { tags: { LightMode: 'ShadowCaster' } },
        },
      ],
    } as unknown as MaterialAsset;

    const webgpu4Bgl: MaterialCookRasterContextLike = {
      backend: 'webgpu',
      capability: 'storage-buffer-atmosphere',
      pipeline: 'forward',
      geometry: 'mesh',
      pass: 'forward',
      profile: 'forgeax-material-wgsl-v1',
      toolchain: 'naga-oil',
      instrumentation: 'none',
    };
    const webgl2Fallback: MaterialCookRasterContextLike = {
      ...webgpu4Bgl,
      backend: 'webgl2',
      capability: 'uniform-fallback',
    };

    const customSourceTemplateProj: MaterialProjectionLike = {
      materialGuid: 'mat-custom-template',
      specializationKey: 'spec-1',
      passes: [{ name: 'Forward', programs: [] }],
      sourceTemplate: {
        sources: { engine: {}, project: { 'game::custom_surface': '/* wgsl */' } },
      },
    };
    const builtinSourceOnlyProj: MaterialProjectionLike = {
      materialGuid: 'mat-builtin-unlit-template',
      specializationKey: 'spec-unlit',
      passes: [{ name: 'forward', module: 'forgeax::default-unlit', programs: [] }],
      sourceTemplate: {
        sources: { engine: { 'forgeax::default-unlit': '/* unlit */' }, project: {} },
      },
    };
    const precookedStaticProj: MaterialProjectionLike = {
      materialGuid: 'mat-precooked',
      specializationKey: 'spec-2',
      passes: [{ name: 'Forward', programs: [] }],
    };

    const selectedPasses: string[] = [];
    const selectPassProgram = vi.fn((_proj, passName: string, _ctx, address: string) => {
      selectedPasses.push(`${passName}:${address}`);
      const e = Object.assign(new Error('not cooked'), {
        code: 'material-specialization-not-cooked',
        detail: { pass: passName },
      });
      throw e;
    });

    // 1. WebGPU 4BGL + custom-surface sourceTemplate: skips redundant naga_oil selectPassProgram.
    const resWebGpuCustomTemplate = validateDeviceMaterialSlotForProjection(
      customSourceTemplateProj,
      'mat-custom-template',
      1,
      customSurfaceAsset,
      webgpu4Bgl,
      'mesh',
      false,
      { selectPassProgram },
    );
    expect(resWebGpuCustomTemplate).toBeUndefined();
    expect(selectPassProgram).not.toHaveBeenCalled();

    // 2. WebGPU 4BGL + built-in source-only Pack material (hasReadyPrograms: false):
    // MUST still invoke selectPassProgram for the active direct pass (not ShadowCaster/Deferred).
    const resWebGpuBuiltinTemplate = validateDeviceMaterialSlotForProjection(
      builtinSourceOnlyProj,
      'mat-builtin-unlit-template',
      1,
      builtinSourceOnlyUnlitAsset,
      webgpu4Bgl,
      'mesh',
      false,
      { selectPassProgram },
    );
    expect(resWebGpuBuiltinTemplate?.error.code).toBe('material-specialization-not-cooked');
    expect(selectedPasses).toEqual(['forward:direct']);

    // 3. WebGPU 4BGL + custom sourceTemplate where native custom shader did NOT lower
    // (hasNativeCustomShader: false): still validates via selectPassProgram.
    const resWebGpuUntranslated = validateDeviceMaterialSlotForProjection(
      customSourceTemplateProj,
      'mat-custom-template',
      1,
      customSurfaceAsset,
      webgpu4Bgl,
      'mesh',
      false,
      { selectPassProgram },
      false,
    );
    expect(resWebGpuUntranslated?.error.code).toBe('material-specialization-not-cooked');
    expect(selectedPasses).toEqual(['forward:direct', 'Forward:direct']);

    // 4. WebGL2 uniform-fallback + custom-surface sourceTemplate: still validates via selectPassProgram.
    const resWebGl2Template = validateDeviceMaterialSlotForProjection(
      customSourceTemplateProj,
      'mat-custom-template',
      1,
      customSurfaceAsset,
      webgl2Fallback,
      'mesh',
      false,
      { selectPassProgram },
    );
    expect(resWebGl2Template?.error.code).toBe('material-specialization-not-cooked');
    expect(selectPassProgram).toHaveBeenCalledTimes(3);

    // 5. WebGPU 4BGL + pre-cooked static projection (no sourceTemplate): still validates via selectPassProgram.
    const resWebGpuStatic = validateDeviceMaterialSlotForProjection(
      precookedStaticProj,
      'mat-precooked',
      1,
      customSurfaceAsset,
      webgpu4Bgl,
      'mesh',
      false,
      { selectPassProgram },
    );
    expect(resWebGpuStatic?.error.code).toBe('material-specialization-not-cooked');
    expect(selectPassProgram).toHaveBeenCalledTimes(4);
  });

  it('(e) KernelAssetBridgeCore records sourceMaterialCompiles.direct.completed > 0 for source-only built-in Pack materials on WebGPU 4BGL while skipping naga_oil for native custom-surface templates', async () => {
    const shaderRegistry = new ShaderRegistry({
      manifestUrl: undefined,
      variantCache: false,
      programCompiler: {
        profile: { compiler: 'test', version: '1', features: [] } as never,
        prepare: () => ({ ok: false, error: new Error('unused') }) as never,
        prepareMaterial: () =>
          ({
            ok: true,
            value: {
              select: () => ({ ok: false, error: new Error('unused') }),
              selectAddress: () => ({
                ok: true,
                value: {
                  program: {
                    wgsl: '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
                    entry: 'fs_main',
                  },
                },
              }),
            },
          }) as never,
      },
    });

    const unlitAsset: MaterialAsset = {
      kind: 'material',
      passes: [
        {
          name: 'forward',
          program: { module: 'forgeax::default-unlit' },
          renderState: { tags: { LightMode: 'Forward' } },
        },
      ],
      parameters: [{ name: 'baseColor', type: 'color', default: [1, 1, 1, 1] }],
      values: { baseColor: [1, 0, 0, 1] },
    } as MaterialAsset;

    const customSurfaceWgsl = `
      fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
        var out: SurfaceData;
        out.baseColor = vec3<f32>(0.2, 0.7, 0.3);
        out.normal = input.vertexNormalWS;
        out.metallic = 0.0;
        out.roughness = 0.5;
        out.emissive = vec3<f32>(0.0);
        out.ao = 1.0;
        out.alpha = 1.0;
        return out;
      }
    `;
    const customSurfaceAsset: MaterialAsset = {
      kind: 'material',
      surface: { module: 'game::native_surface' },
      passes: [
        {
          name: 'Forward',
          program: {
            module: 'forgeax::default-standard-pbr',
            moduleSlots: { surface: 'game::native_surface' },
          },
          renderState: { tags: { LightMode: 'Forward' } },
        },
        {
          name: 'ShadowCaster',
          program: { module: 'forgeax::default-shadow-caster' },
          renderState: { tags: { LightMode: 'ShadowCaster' } },
        },
      ],
      parameters: [],
      values: {},
    } as unknown as MaterialAsset;

    const preparedUnlitRes = await shaderRegistry.prepareMaterialTemplate({
      guid: '01900000-0000-7000-8000-000000000901',
      material: unlitAsset,
      sources: { engine: { 'forgeax::default-unlit': '/* unlit */' }, project: {} },
    } as never);
    if (!preparedUnlitRes.ok) throw preparedUnlitRes.error;
    const preparedUnlit = preparedUnlitRes.value;
    const preparedCustomRes = await shaderRegistry.prepareMaterialTemplate({
      guid: '01900000-0000-7000-8000-000000000902',
      material: customSurfaceAsset,
      sources: { engine: {}, project: { 'game::native_surface': customSurfaceWgsl } },
    } as never);
    if (!preparedCustomRes.ok) throw preparedCustomRes.error;
    const preparedCustom = preparedCustomRes.value;

    const projections = new Map<number, MaterialProjectionLike>([
      [
        1,
        {
          materialGuid: '01900000-0000-7000-8000-000000000901',
          specializationKey: 'spec-unlit',
          passes: [{ name: 'forward', module: 'forgeax::default-unlit', programs: [] }],
          sourceTemplate: {
            sources: { engine: { 'forgeax::default-unlit': '/* unlit */' }, project: {} },
          },
        },
      ],
      [
        2,
        {
          materialGuid: '01900000-0000-7000-8000-000000000902',
          specializationKey: 'spec-custom',
          passes: [{ name: 'Forward', module: 'forgeax::default-standard-pbr', programs: [] }],
          sourceTemplate: {
            sources: { engine: {}, project: { 'game::native_surface': customSurfaceWgsl } },
          },
        },
      ],
    ]);

    const registeredShaders: Array<{ readonly key: string; readonly lazy: boolean }> = [];
    const mockSource = {
      supportsScene4Bgl: true,
      supportsForwardExtras: true,
      registerCustomShader: vi.fn((key: unknown, _code: unknown, opts?: { lazy?: boolean }) => {
        registeredShaders.push({ key: String(key), lazy: opts?.lazy === true });
        return ok(1 as ShaderProgramId);
      }),
      getCustomShaderCode: () => undefined,
      ensureMaterial: vi.fn(() => ok(undefined)),
      updateMaterialExtraParams: vi.fn(() => true),
      removeMaterial: vi.fn(),
      ensureMesh: vi.fn(() => ok(undefined)),
      removeMesh: vi.fn(),
      ensureTexture: vi.fn(() => ok(undefined)),
      removeTexture: vi.fn(),
      ensureSampler: vi.fn(() => ok(undefined)),
    };

    const webgpu4Bgl: MaterialCookRasterContextLike = {
      backend: 'webgpu',
      capability: 'storage-buffer-atmosphere',
      pipeline: 'forward',
      geometry: 'mesh',
      pass: 'forward',
      profile: 'forgeax-material-wgsl-v1',
      toolchain: 'naga-oil',
      instrumentation: 'none',
    };

    const bridge = new KernelAssetBridgeCore(mockSource as never, webgpu4Bgl, {
      copyAsset: () => undefined,
      packMeshVertices: () => ({}) as never,
      isSingleLayerMedium: () => false,
      readSingleLayerMediumModule: () => undefined,
      compileSingleLayerMedium: () => '',
      selection: {
        selectPassProgram(proj, passName, ctx, address, vertexColorAvailable) {
          const prepared =
            proj.materialGuid === '01900000-0000-7000-8000-000000000901'
              ? preparedUnlit
              : preparedCustom;
          return prepared.selectAddress?.(
            { pass: passName, context: ctx, vertexColorAvailable } as never,
            address,
          );
        },
      },
    });

    const mockRegistry = {
      shaderRegistry,
      getMaterialProjection: (handle: number) => ({ ok: true, value: projections.get(handle) }),
      guidOf: (handle: number) => projections.get(handle)?.materialGuid,
    };

    // 1. Built-in source-only unlit material (hasReadyPrograms: false):
    // Admission succeeds and first active slot validation records direct compile > 0, scene-index = 0.
    expect(
      bridge.ensureCoreMaterial(
        mockRegistry as never,
        1 as never,
        { revision: 1, asset: unlitAsset } as never,
        0,
      ),
    ).toBe(true);
    expect(bridge.getMaterialSlotFailure(1, 10, false)).toBeUndefined();
    const afterUnlit = shaderRegistry.programTemplateInspection().sourceMaterialCompiles;
    expect(afterUnlit.direct?.completed ?? 0).toBe(1);
    expect(afterUnlit['scene-index']?.completed ?? 0).toBe(0);

    // 2. Custom surface_v1 sourceTemplate material on WebGPU 4BGL:
    // Compiles native 4BGL custom shader directly with lazy companions and triggers 0 extra
    // naga_oil selectPassProgram compiles on slot validation.
    expect(
      bridge.ensureCoreMaterial(
        mockRegistry as never,
        2 as never,
        { revision: 1, asset: customSurfaceAsset } as never,
        0,
      ),
    ).toBe(true);
    expect(registeredShaders.some((s) => s.key.startsWith('ecs.surface:') && !s.lazy)).toBe(true);
    const companionEntries = registeredShaders.filter(
      (s) => s.key.includes(':fgbuf') || s.key.includes(':gbuf'),
    );
    expect(companionEntries.length).toBeGreaterThan(0);
    expect(companionEntries.every((s) => s.lazy)).toBe(true);
    expect(bridge.getMaterialSlotFailure(2, 10, false)).toBeUndefined();
    const afterCustom = shaderRegistry.programTemplateInspection().sourceMaterialCompiles;
    expect(afterCustom.direct?.completed ?? 0).toBe(1);
    expect(afterCustom['scene-index']?.completed ?? 0).toBe(0);
  });
});
