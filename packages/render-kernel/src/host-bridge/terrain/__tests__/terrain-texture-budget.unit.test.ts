import { linkForwardPass } from '@forgeax/engine-shader/kernel-frame';
import type { TerrainAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type { KernelSceneSource, KernelStandardRenderObjectInput } from '../../../core-index.js';
import { ok } from '../../../errors.js';
import {
  buildTerrainBakedIdsDeferredGbufferShader,
  buildTerrainBakedWeightsDeferredGbufferShader,
} from '../terrain-shaders.js';
import {
  buildTerrainBakedIds4BglShader,
  buildTerrainBakedIdsRtHitEvalWgsl,
  buildTerrainBakedWeights4BglShader,
  buildTerrainBakedWeightsRtHitEvalWgsl,
  configureKernelTerrainHooks,
  EcsTerrainSync,
  TERRAIN_BAKED_CUSTOM_LAYOUT,
  TERRAIN_IDS_RT_HIT_EVAL_SHADER_KEY,
  TERRAIN_RT_HIT_EVAL_EXTRA_BINDINGS,
  TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY,
} from '../terrain-sync.js';

function countFragmentSampledTextures(
  layout: readonly { readonly visibility: string; readonly kind: string }[],
): number {
  let count = 0;
  for (const entry of layout) {
    if (entry.visibility !== 'vertex' && entry.kind.startsWith('texture')) {
      count += 1;
    }
  }
  return count;
}

describe('Terrain 4-BGL sampled texture stage budget (16-texture WebGPU GPUs)', () => {
  it('omits unused standard PBR slots so Terrain stays within the 16-texture fragment budget', () => {
    const fragTex = countFragmentSampledTextures(TERRAIN_BAKED_CUSTOM_LAYOUT);
    // Group 2 uses up to 8 fragment sampled textures on 16-texture WebGPU devices.
    expect(fragTex).toBe(6);
    expect(8 + fragTex).toBeLessThanOrEqual(16);

    const bindings = new Set(TERRAIN_BAKED_CUSTOM_LAYOUT.map((entry) => entry.binding));
    expect(bindings).toEqual(new Set([1, 2, 3, 7, 8, 9, 10, 11]));
    expect(bindings.has(4)).toBe(false);
    expect(bindings.has(5)).toBe(false);
    expect(bindings.has(6)).toBe(false);
  });

  it('generates baked weights and IDs shaders without unused standard PBR texture declarations', () => {
    for (const shader of [
      buildTerrainBakedWeights4BglShader(false),
      buildTerrainBakedIds4BglShader(false),
    ]) {
      const code = linkForwardPass(shader, false).code;
      expect(code).toContain('@group(1) @binding(1) var t_albedo: texture_2d<f32>;');
      expect(code).toContain('@group(1) @binding(3) var t_normal: texture_2d<f32>;');
      expect(code).toContain(
        '@group(1) @binding(7) var terrainColorLayers: texture_2d_array<f32>;',
      );
      expect(code).toContain(
        '@group(1) @binding(10) var terrainEmissionLayers: texture_2d_array<f32>;',
      );
      expect(code).not.toContain('t_metallic_roughness');
      expect(code).not.toContain('t_emissive');
      expect(code).not.toContain('t_occlusion');
    }

    for (const gbufCode of [
      buildTerrainBakedWeightsDeferredGbufferShader(false, false),
      buildTerrainBakedWeightsDeferredGbufferShader(true, true),
      buildTerrainBakedIdsDeferredGbufferShader(false, true),
    ]) {
      expect(gbufCode).toContain('@group(1) @binding(1) var t_albedo: texture_2d<f32>;');
      expect(gbufCode).toContain(
        '@group(1) @binding(7) var terrainColorLayers: texture_2d_array<f32>;',
      );
      expect(gbufCode).not.toContain('t_metallic_roughness');
      expect(gbufCode).not.toContain('t_emissive');
      expect(gbufCode).not.toContain('t_occlusion');
    }
  });

  it('P0-06: validates terrain weights & IDs RT Hit-Eval compute shaders via Naga without forbidden fragment ops', async () => {
    const { parse, validate } = await import('../../../../../shader-compiler/src/naga/index');
    for (const [label, wgsl] of [
      ['terrain-weights-rt-hit-eval', buildTerrainBakedWeightsRtHitEvalWgsl()],
      ['terrain-ids-rt-hit-eval', buildTerrainBakedIdsRtHitEvalWgsl()],
    ] as const) {
      expect(wgsl, label).toContain('fn cs_eval_hit_surface(');
      expect(wgsl, label).not.toContain('dpdx(');
      expect(wgsl, label).not.toContain('dpdy(');
      expect(wgsl, label).not.toContain('textureSampleGrad(');
      // Matches TERRAIN_BAKED_CUSTOM_LAYOUT omitting standard slots 4, 5, 6 (bindings 11, 12, 13).
      expect(wgsl, label).not.toContain('@binding(11)');
      expect(wgsl, label).not.toContain('@binding(12)');
      expect(wgsl, label).not.toContain('@binding(13)');
      expect(wgsl, label).toContain('@binding(14) var terrainColorLayers: texture_2d_array<f32>;');
      expect(wgsl, label).toContain('@binding(18) var terrainLayerSampler: sampler;');

      const parsed = await parse(wgsl);
      expect(parsed.ok, `${label} parse failed: ${parsed.ok ? '' : parsed.error.message}`).toBe(
        true,
      );
      const validated = await validate(parsed.unwrap());
      expect(
        validated.ok,
        `${label} validate failed: ${validated.ok ? '' : validated.error.message}`,
      ).toBe(true);
      if (validated.ok) validated.unwrap().free();
    }
  });

  it('P0-06: registers terrain RT Hit-Eval shaders and moves splat weights off baseColorTextureKey', () => {
    const TerrainComp = { name: 'Terrain' };
    configureKernelTerrainHooks({
      Terrain: TerrainComp,
      Transform: { name: 'Transform' },
      GlobalTransform: { name: 'GlobalTransform' },
      ShadowParticipation: { name: 'ShadowParticipation' },
      runtimeAssetReference: () => undefined,
      terrainHeightAtlas: () => ({ tileColumns: 1, tileRows: 1 }),
      terrainHeightMipOffset: () => 16,
      parseKtx2: () => ({ ok: false }),
      transcodeKtx2: async () => ({ ok: false }),
      transcodeBasis: async () => ({ ok: false }),
    });

    const registeredShaders = new Map<
      string,
      { readonly code: unknown; readonly opts?: unknown }
    >();
    const ensuredMaterials: Record<string, unknown>[] = [];
    let nextTex = 1;
    let nextSampler = 1;
    let nextShader = 1;
    let nextBuf = 1;
    const fakeSource = {
      supportsForwardExtras: true,
      ensureTexture: () => ok(undefined),
      removeTexture: () => ok(undefined),
      ensureMesh: () => ok(undefined),
      removeMesh: () => ok(undefined),
      removeMaterial: () => ok(undefined),
      registerCustomShader: (key: string, code: unknown, opts?: unknown) => {
        registeredShaders.set(key, { code, opts });
        return ok(undefined);
      },
      ensureMaterial: (input: Record<string, unknown>) => {
        ensuredMaterials.push(input);
        return ok(undefined);
      },
    } as unknown as KernelSceneSource;

    const fakeBakeHost = {
      assets: {
        createTexture: () => ok(nextTex++ as never),
        destroyTexture: () => ok(undefined),
        createSampler: () => ok(nextSampler++ as never),
        destroySampler: () => ok(undefined),
        registerShaderProgram: () => ok(nextShader++ as never),
        destroyShaderProgram: () => ok(undefined),
        createBuffer: () => ok(nextBuf++ as never),
        destroyBuffer: () => ok(undefined),
        writeBuffer: () => ok(undefined),
        uploadTexture2D: () => ok(undefined),
      },
      registerExternalTexture: () => ok(undefined),
      unregisterExternalTexture: () => true,
      executeBakeCompute: () => true,
    };

    const sync = new EcsTerrainSync(fakeSource, fakeBakeHost as never, true);
    const terrainAsset: TerrainAsset = {
      kind: 'terrain',
      columns: 4,
      rows: 4,
      subsectionVertices: 4,
      spacing: 2,
      heights: new Float32Array(16),
      weights: new Float32Array(16 * 2).fill(0.5),
      layers: [
        { blend: 'weight', period: 4, material: '' },
        { blend: 'weight', period: 8, material: '' },
      ],
    } as unknown as TerrainAsset;

    const fakeWorld = {
      assets: {
        revision: () => ({ ok: true as const, value: 1 }),
        snapshot: () => ({
          ok: true as const,
          value: {
            read: () => ({ ok: true as const, value: terrainAsset }),
            dispose: () => {},
          },
        }),
      },
      components: { resolve: () => TerrainComp },
      query: () => ({
        ok: true as const,
        value: {
          forEach: (
            fn: (row: { readonly entity: number; get(): { readonly asset: number } }) => void,
          ) => fn({ entity: 7, get: () => ({ asset: 42 }) }),
        },
      }),
      get: () => ({ ok: false as const }),
    };

    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    sync.sync(fakeWorld as never, upserts, removed);

    expect(registeredShaders.has(TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY)).toBe(true);
    expect(registeredShaders.has(TERRAIN_IDS_RT_HIT_EVAL_SHADER_KEY)).toBe(true);
    expect(registeredShaders.get(TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY)?.opts).toMatchObject({
      computeEntryPoint: 'cs_eval_hit_surface',
      layoutFamilyId: 0,
      lazy: true,
    });

    expect(ensuredMaterials).toHaveLength(1);
    const mat = ensuredMaterials[0];
    // Raw RGBA splat weights MUST NOT be bound to baseColorTextureKey (or normalTextureKey)!
    expect(mat?.baseColorTextureKey).toBeUndefined();
    expect(mat?.normalTextureKey).toBeUndefined();
    expect(mat?.customRtHitEvalShaderKey).toBe(TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY);
    expect(mat?.customRtHitEvalExtraBindings).toEqual(TERRAIN_RT_HIT_EVAL_EXTRA_BINDINGS);
    // Raster & Card Capture continue receiving weightTexKey @1 and detail @3 via customBindings.
    const customBindings = mat?.customBindings as readonly {
      readonly binding: number;
      readonly textureKey?: string;
    }[];
    expect(customBindings.some((b) => b.binding === 1 && b.textureKey?.includes('weights'))).toBe(
      true,
    );
    expect(customBindings.some((b) => b.binding === 3)).toBe(true);
    expect(customBindings.some((b) => b.binding === 7)).toBe(true);
    // Fallback scalar baseColor averages active terrain layers instead of pure white [1,1,1,1].
    const bc = mat?.baseColor as readonly [number, number, number, number];
    expect(bc[0]).toBeCloseTo((0.42 + 0.54) / 2, 4);
    expect(bc[1]).toBeCloseTo((0.48 + 0.46) / 2, 4);
    expect(bc[2]).toBeCloseTo((0.32 + 0.36) / 2, 4);
    expect(bc[3]).toBe(1);
  });

  it('H3 / TS-H11: terrain RT Hit-Eval fixes TBN handedness, vertical-X fallback, -1 layer guard, and avoids kernel-wgsl bundle leak', async () => {
    const weightsWgsl = buildTerrainBakedWeightsRtHitEvalWgsl();
    const idsWgsl = buildTerrainBakedIdsRtHitEvalWgsl();

    for (const wgsl of [weightsWgsl, idsWgsl]) {
      // Tangent fallback for abs(wn.x) > 0.9 uses (0,0,1), never collinear (1,0,0) or zero.
      expect(wgsl).toContain(
        'let _trn_ref = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), abs(wn.x) > 0.9);',
      );
      expect(wgsl).toContain('vec3<f32>(0.0, 0.0, 1.0),');
      // Bitangent handedness matches raster terrain: cross(_trn_t, wn), NOT cross(wn, _trn_t).
      expect(wgsl).toContain('let _trn_b = cross(_trn_t, wn);');
      expect(wgsl).not.toContain('cross(wn, _trn_t)');
    }

    // Unused weight layer slot (-1) is guarded before sampling and overlay mode 2.
    expect(weightsWgsl).toContain('let _layer_idx = i32(_trn_indices[_i]);');
    expect(weightsWgsl).toContain(
      'if (_layer_idx < 0 || (!_is_height && _trn_authored[_i] <= 1e-5))',
    );
    expect(weightsWgsl).toContain('if (i32(_trn_indices[_i]) >= 0 && _trn_modes[_i] == 2.0)');

    // Bundle-leak guard: terrain-shaders.ts must not import the full internal kernel-wgsl barrel.
    const { readFileSync } = await import('node:fs');
    const shaderSrc = readFileSync(new URL('../terrain-shaders.ts', import.meta.url), 'utf8');
    expect(shaderSrc).not.toMatch(/from\s+['"]@forgeax\/engine-shader\/internal\/kernel-wgsl['"]/);
    expect(shaderSrc).not.toContain('kernelDynamicGiWgsl');
  });
});
