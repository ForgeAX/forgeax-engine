import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Materials } from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import {
  GPU_TEXTURE_BUILTIN_FILTERS,
  GPU_TEXTURE_PROC_COMMON_WGSL,
  PROCEDURAL_V1_WGSL,
  RENDER_WGSL_ASSETS,
} from '@forgeax/engine-shader';
import type {
  AssetHandle,
  TextureGenerationRasterPass,
  TextureGeneratorAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { samplerContribution } from '../assets/asset-decoders';
import { type GpuPbrParamValue, GpuTextures } from '../gpu-textures';

const SAMPLE_HEIGHT_WGSL = /* wgsl */ `
fn fs_height(uv: vec2<f32>) -> vec4<f32> {
  let t = procTileGrid(uv, vec2<f32>(4.0, 8.0), 0.5, vec2<f32>(0.06, 0.08), 0.08, params.seed);
  return vec4<f32>(mix(0.15, 0.78, t.mask), t.mask, t.tileId, 0.5);
}
`;

const SAMPLE_COLORIZE_WGSL = /* wgsl */ `
fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut {
  let col = mix(vec3<f32>(0.4, 0.38, 0.35), vec3<f32>(params.tintR, 0.14, 0.08), h.y);
  return GpuPbrOut(col, ao, mix(0.92, 0.65, h.y), 0.0);
}
`;

describe('GpuTextures procedural PBR builder (unit)', () => {
  it('builds a complete height-first procedural PBR DAG with SlopeBlur, Gaussian blur, AO, curvature, and Toksvig co-mipmaps', () => {
    const assets = new AssetRegistry();
    const res = GpuTextures.bakePbr(assets, {
      size: 256,
      slopeBlur: { intensity: 0.4, mode: 'min', noiseScale: 10, seed: 3, samples: 6 },
      blur: { radius: 1.5, samples: 4 },
      normalStrength: 2.5,
      ao: { radius: 8, strength: 1.2, bias: 0.01 },
      curvature: { radius: 2, strength: 1.5 },
      toksvigMips: true,
      keepHeight: true,
      params: { seed: 7, tintR: 0.55 },
      heightWgsl: SAMPLE_HEIGHT_WGSL,
      colorizeWgsl: SAMPLE_COLORIZE_WGSL,
    });
    expect(res.ok).toBe(true);
    const set = res.unwrap();

    // Runtime texture-generator automatically receives a UUID so gpu-texture outputs bind cleanly.
    const guid = assets.guidOf(set.generator);
    expect(guid).toMatch(/^[0-9a-f-]{36}$/);
    expect(set.height).toBeDefined();

    const gen = assets.read(set.generator).unwrap();
    expect(gen.kind).toBe('texture-generator');
    expect(gen.outputs.albedo?.format).toBe('rgba8unorm-srgb');
    expect(gen.outputs.albedo?.mips).toEqual({ kind: 'generate' });
    expect(gen.outputs.normal?.mips).toEqual({ kind: 'custom', levelCount: 9 });
    expect(gen.outputs.orm?.mips).toEqual({ kind: 'custom', levelCount: 9 });
    expect(gen.outputs.height?.format).toBe('rgba16float');

    const rasterPasses = gen.passes.filter(
      (p): p is TextureGenerationRasterPass => p.kind === 'raster',
    );
    const modules = rasterPasses.map((p) => `${p.program.module}:${p.program.fragmentEntry}`);
    expect(modules.slice(0, 8)).toEqual([
      'forgeax::proc-height-inline:_fx_proc_height_main',
      'forgeax::proc-slope-blur:fs_slope_blur',
      'forgeax::proc-blur:fs_blur_h',
      'forgeax::proc-blur:fs_blur_v',
      'forgeax::proc-height-to-normal:fs_height_to_normal',
      'forgeax::proc-height-to-ao:fs_height_to_ao',
      'forgeax::proc-normal-to-curvature:fs_normal_to_curvature',
      'forgeax::proc-colorize-inline:_fx_proc_colorize_main',
    ]);
    // 256x256 has 9 mip levels -> 8 Toksvig co-mipmap passes (mip 1..8)
    const toksvigPasses = rasterPasses.slice(8);
    expect(toksvigPasses).toHaveLength(8);
    expect(toksvigPasses.map((p) => p.mipLevel)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(toksvigPasses[0]?.reads).toEqual({
      prevNormal: { kind: 'local', name: 'normal', mipLevel: 0 },
      prevOrm: { kind: 'local', name: 'orm', mipLevel: 0 },
    });

    // Live parameter update succeeds on runtime-created generator and bumps revision.
    const revBefore = assets.revision(set.generator).unwrap();
    const updated = assets.update(set.generator, {
      values: { ...gen.values, tintR: 0.12 },
    });
    expect(updated.ok).toBe(true);
    expect(assets.revision(set.generator).unwrap()).toBeGreaterThan(revBefore);

    // Dispose releases all output handles + generator and cleans up the runtime GUID map.
    set.dispose();
    set.dispose(); // idempotent
    expect(assets.guidOf(set.generator)).toBeUndefined();
    expect(assets.read(set.albedo).ok).toBe(false);
    expect(assets.read(set.generator).ok).toBe(false);
  });

  it('supports minimal mode (no filters, no AO/curvature, no Toksvig) and fs_pbr_alpha cutout outputs', () => {
    const assets = new AssetRegistry();
    const set = GpuTextures.bakePbr(assets, {
      size: 128,
      ao: false,
      curvature: false,
      toksvigMips: false,
      blur: { radius: 4, direction: [1, 0] },
      heightWgsl:
        'fn fs_height(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(0.5, 1.0, 0.0, 0.0); }',
      colorizeWgsl: /* wgsl */ `
        fn fs_pbr_alpha(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrAlphaOut {
          return GpuPbrAlphaOut(vec4<f32>(0.2, 0.5, 0.15, step(0.2, uv.x)), ao, 0.5, 0.0);
        }
      `,
    }).unwrap();

    const gen = assets.read(set.generator).unwrap();
    expect(gen.outputs.normal?.mips).toEqual({ kind: 'generate' });
    expect(gen.outputs.orm?.mips).toEqual({ kind: 'generate' });
    expect(gen.passes).toHaveLength(4); // height + directional blur + heightToNormal + colorize
    const colorizePass = gen.passes[3] as TextureGenerationRasterPass;
    expect(colorizePass.program.wgsl).toContain('fs_pbr_alpha(');
    expect(set.height).toBeUndefined();
    set.dispose();
  });

  it('rejects invalid sizes, empty WGSL, reserved parameter names, and non-finite/oversized params', () => {
    const assets = new AssetRegistry();
    expect(
      GpuTextures.bakePbr(assets, {
        size: 300,
        heightWgsl: SAMPLE_HEIGHT_WGSL,
        colorizeWgsl: SAMPLE_COLORIZE_WGSL,
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakePbr(assets, {
        size: 32,
        heightWgsl: SAMPLE_HEIGHT_WGSL,
        colorizeWgsl: SAMPLE_COLORIZE_WGSL,
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakePbr(assets, {
        size: 128,
        heightWgsl: '   ',
        colorizeWgsl: SAMPLE_COLORIZE_WGSL,
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakePbr(assets, {
        size: 128,
        params: { normalStrength: 3.0 },
        heightWgsl: SAMPLE_HEIGHT_WGSL,
        colorizeWgsl: SAMPLE_COLORIZE_WGSL,
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakePbr(assets, {
        size: 128,
        params: { bad: Number.NaN },
        heightWgsl: SAMPLE_HEIGHT_WGSL,
        colorizeWgsl: SAMPLE_COLORIZE_WGSL,
      }).ok,
    ).toBe(false);
  });

  it('creates custom low-level graphs via GpuTextures.createGraph with atomic cleanup', () => {
    const assets = new AssetRegistry();
    const recipe: TextureGeneratorAsset = {
      kind: 'texture-generator',
      values: { gain: 0.8 },
      inputs: {},
      outputs: {
        mask: {
          shape: { viewDimension: '2d', extent: { width: 64, height: 64 } },
          format: 'rgba8unorm',
          colorSpace: 'linear',
          mips: { kind: 'none' },
        },
      },
      transient: {},
      passes: [
        {
          kind: 'raster',
          program: {
            module: 'custom::mask',
            fragmentEntry: 'fs_mask',
            wgsl: /* wgsl */ `
              struct P { _textureSize: vec2<f32>, gain: f32 };
              @group(0) @binding(0) var<uniform> p: P;
              @fragment fn fs_mask(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
                let uv = pos.xy / p._textureSize;
                return vec4<f32>(procFbm2Tile(uv, vec2<f32>(4.0), 3u, 1.0) * p.gain, 0.0, 0.0, 1.0);
              }
            `,
          },
          reads: {},
          writes: ['mask'],
        },
      ],
    };
    const graph = GpuTextures.createGraph<'mask'>(assets, recipe).unwrap();
    const tex = assets.read(graph.outputs.mask).unwrap();
    expect(tex.kind).toBe('gpu-texture');
    expect(tex.source.output).toBe('mask');
    graph.dispose();
    expect(assets.read(graph.outputs.mask).ok).toBe(false);
  });

  it('builds Standard PBR slot bindings via GpuTextures.pbrBindings with optional sampler and UV transforms', () => {
    const assets = new AssetRegistry();
    const set = GpuTextures.bakePbr(assets, {
      size: 64,
      ao: false,
      curvature: false,
      toksvigMips: false,
      heightWgsl: SAMPLE_HEIGHT_WGSL,
      colorizeWgsl: SAMPLE_COLORIZE_WGSL,
      params: { seed: 1, tintR: 0.4 },
    }).unwrap();

    const bare = GpuTextures.pbrBindings(set);
    expect(bare).toEqual({
      roughness: 1,
      metallic: 1,
      baseColorTexture: set.albedo,
      normalTexture: set.normal,
      metallicRoughnessTexture: set.orm,
      occlusionTexture: set.orm,
    });
    expect('normalScale' in bare).toBe(false);
    expect('occlusionStrength' in bare).toBe(false);

    const repeatSampler = 99 as AssetHandle<'sampler'>;
    const configured = GpuTextures.pbrBindings(set, {
      sampler: repeatSampler,
      set: 1,
      scale: [2, 3],
      offset: [0.25, 0.5],
      rotation: 0.4,
      normalScale: [1.3, 1.3],
      occlusionStrength: 0.85,
    });
    const expectedCoords = {
      set: 1,
      transform: { scale: [2, 3], offset: [0.25, 0.5], rotation: 0.4 },
    };
    expect(configured).toEqual({
      roughness: 1,
      metallic: 1,
      baseColorTexture: {
        texture: set.albedo,
        sampler: repeatSampler,
        coordinates: expectedCoords,
      },
      normalTexture: { texture: set.normal, sampler: repeatSampler, coordinates: expectedCoords },
      metallicRoughnessTexture: {
        texture: set.orm,
        sampler: repeatSampler,
        coordinates: expectedCoords,
      },
      occlusionTexture: { texture: set.orm, sampler: repeatSampler, coordinates: expectedCoords },
      normalScale: [1.3, 1.3],
      occlusionStrength: 0.85,
    });

    // Direct spread compiles cleanly under exactOptionalPropertyTypes and builds valid MaterialAssets.
    const stdMat = Materials.standard({ baseColor: [1, 1, 1, 1], ...configured });
    expect(stdMat.values?.roughness).toBe(1);
    expect(stdMat.values?.metallic).toBe(1);
    expect(stdMat.values?.occlusionStrength).toBe(0.85);
    const coatMat = Materials.surface({
      shadingModel: 'clear-coat',
      baseColor: [1, 1, 1, 1],
      clearcoat: 0.7,
      ...bare,
    });
    expect(coatMat.values?.baseColorTexture).toBe(set.albedo);
    expect(coatMat.values?.occlusionTexture).toBe(set.orm);
    set.dispose();
  });

  it('compiles every GpuTextures.bakePbr WGSL snippet in pbr-materials.md through Rust Naga', async () => {
    const doc = readFileSync(
      fileURLToPath(new URL('../../features/pbr-materials.md', import.meta.url)),
      'utf8',
    );
    const bakeBlocks = [
      ...doc.matchAll(/GpuTextures\.bakePbr\s*\(\s*assets\s*,\s*\{([\s\S]*?)\}\s*\)/g),
    ];
    expect(bakeBlocks.length).toBeGreaterThanOrEqual(1);

    const wasm = await ensureReady();
    const fullscreenVs = RENDER_WGSL_ASSETS['ecs/gpu-texture/fullscreen-vertex'];
    const procRe = /\bproc[A-Z]\w*\b|\bProc(?:Voronoi|Tile)\b/;
    const helperRe = /\bproc(?:WrapTexel|LoadWrap|SampleWrap)\b/;
    const compose = (raw: string) => {
      const stripped = raw
        .split('\n')
        .filter(
          (line) =>
            !line.trimStart().startsWith('#define_import_path') &&
            !line.trimStart().startsWith('#import'),
        )
        .join('\n');
      const parts = [fullscreenVs];
      if (procRe.test(stripped)) parts.push(PROCEDURAL_V1_WGSL);
      if (helperRe.test(stripped)) parts.push(GPU_TEXTURE_PROC_COMMON_WGSL);
      parts.push(stripped);
      return parts.join('\n');
    };
    const validateWgsl = (label: string, code: string) => {
      try {
        const parsed = wasm.parse(code);
        const validated = (wasm.validate as unknown as (m: unknown) => { free(): void })(parsed);
        validated.free();
      } catch (e) {
        throw new Error(
          `Naga validation failed for ${label}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    };

    const assets = new AssetRegistry();
    for (let i = 0; i < bakeBlocks.length; i++) {
      const body = bakeBlocks[i]?.[1] ?? '';
      const heightWgsl = /heightWgsl\s*:\s*(?:\/\*\s*wgsl\s*\*\/\s*)?`([\s\S]*?)`/.exec(body)?.[1];
      const colorizeWgsl = /colorizeWgsl\s*:\s*(?:\/\*\s*wgsl\s*\*\/\s*)?`([\s\S]*?)`/.exec(
        body,
      )?.[1];
      expect(heightWgsl, `bakePbr doc block #${i} heightWgsl`).toBeDefined();
      expect(colorizeWgsl, `bakePbr doc block #${i} colorizeWgsl`).toBeDefined();

      const params: Record<string, GpuPbrParamValue> = {};
      const paramsBlock = /params\s*:\s*\{([^}]*)\}/.exec(body)?.[1] ?? '';
      for (const match of paramsBlock.matchAll(/([A-Za-z_]\w*)\s*:\s*([^,}]+)/g)) {
        const key = match[1] as string;
        const val = Number.parseFloat((match[2] ?? '').trim());
        params[key] = Number.isFinite(val) ? val : 1;
      }

      const baked = GpuTextures.bakePbr(assets, {
        size: 128,
        params,
        heightWgsl: heightWgsl as string,
        colorizeWgsl: colorizeWgsl as string,
      }).unwrap();
      const gen = assets.read(baked.generator).unwrap();
      for (const pass of gen.passes) {
        if (pass.kind !== 'raster') continue;
        const raw = pass.program.wgsl ?? GPU_TEXTURE_BUILTIN_FILTERS[pass.program.module];
        expect(raw, `missing WGSL for ${pass.program.module}`).toBeDefined();
        validateWgsl(`pbr-materials.md#${i}/${pass.program.module}`, compose(raw as string));
      }
      baked.dispose();
    }
  });

  it('builds GPU studio environments via GpuTextures.bakeStudioEnvironment (including product-strip & custom cards) and compiles all env WGSL via Naga', async () => {
    const assets = new AssetRegistry();
    for (const preset of [
      'studio',
      'atelier',
      'jewelry',
      'warm-gallery',
      'cool-lab',
      'product-strip',
    ] as const) {
      const env = GpuTextures.bakeStudioEnvironment(assets, { preset, width: 256 }).unwrap();
      const tex = assets.read(env.equirect).unwrap();
      expect(tex.kind).toBe('gpu-texture');
      expect(tex.format).toBe('rgba16float');
      expect(tex.shape.extent).toEqual({ width: 256, height: 128 });
      const gen = assets.read(env.generator).unwrap();
      expect(gen.passes).toHaveLength(1);
      expect(gen.passes[0]?.program.module).toBe('forgeax::proc-studio-env');
      const cardMeta = gen.values.cardMeta as readonly number[];
      if (preset === 'product-strip') {
        expect(cardMeta[0]).toBe(5);
        expect((gen.values.cardColors as readonly number[]).length).toBe(32);
        expect((gen.values.cardConfigs as readonly number[]).length).toBe(32);
        expect((gen.values.cardSoftness as readonly number[]).length).toBe(8);
      } else {
        // Existing 5 presets retain cardCount = 0 for 100% backward compatibility.
        expect(cardMeta[0]).toBe(0);
      }
      env.dispose();
      env.dispose(); // idempotent
      expect(assets.read(env.equirect).ok).toBe(false);
    }

    // Custom additive strip cards + negative-fill dark studio flags.
    const customEnv = GpuTextures.bakeStudioEnvironment(assets, {
      preset: 'studio',
      width: 256,
      cards: [
        {
          azimuthRad: 1.0,
          elevationRad: 0.25,
          widthRad: 0.24,
          heightRad: 1.2,
          color: [1.0, 0.95, 0.9],
          intensity: 9.0,
          softness: 0.04,
        },
        {
          azimuthRad: -0.6,
          elevationRad: 0.1,
          widthRad: 0.4,
          heightRad: 1.0,
          intensity: -0.85,
        },
      ],
    }).unwrap();
    const customGen = assets.read(customEnv.generator).unwrap();
    expect(customGen.values.cardMeta).toEqual([2, 0, 0, 0]);
    expect((customGen.values.cardColors as readonly number[]).slice(0, 8)).toEqual([
      1.0, 0.95, 0.9, 9.0, 1, 1, 1, -0.85,
    ]);
    // widthRad / heightRad are converted to half-extents for _studioCardMask.
    expect((customGen.values.cardConfigs as readonly number[]).slice(0, 8)).toEqual([
      1.0, 0.25, 0.12, 0.6, -0.6, 0.1, 0.2, 0.5,
    ]);
    expect((customGen.values.cardSoftness as readonly number[]).slice(0, 2)).toEqual([0.04, 0.16]);
    customEnv.dispose();

    expect(GpuTextures.bakeStudioEnvironment(assets, { width: 300 }).ok).toBe(false);
    expect(GpuTextures.bakeStudioEnvironment(assets, { keyIntensity: -1 }).ok).toBe(false);
    expect(GpuTextures.bakeStudioEnvironment(assets, { exposure: Number.NaN }).ok).toBe(false);
    expect(
      GpuTextures.bakeStudioEnvironment(assets, {
        cards: Array.from({ length: 9 }, () => ({
          azimuthRad: 0,
          elevationRad: 0,
          widthRad: 0.2,
          heightRad: 0.2,
          intensity: 1,
        })),
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakeStudioEnvironment(assets, {
        cards: [{ azimuthRad: 0, elevationRad: 0, widthRad: 0, heightRad: 0.2, intensity: 1 }],
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakeStudioEnvironment(assets, {
        cards: [{ azimuthRad: 0, elevationRad: 0, widthRad: 0.2, heightRad: 0.2, intensity: -1.5 }],
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakeStudioEnvironment(assets, {
        cards: [
          {
            azimuthRad: 0,
            elevationRad: 0,
            widthRad: 0.2,
            heightRad: 0.2,
            intensity: 1,
            softness: 0,
          },
        ],
      }).ok,
    ).toBe(false);

    const wasm = await ensureReady();
    const fullscreenVs = RENDER_WGSL_ASSETS['ecs/gpu-texture/fullscreen-vertex'];
    const validate = (label: string, code: string) => {
      try {
        const parsed = wasm.parse(code);
        const validated = (wasm.validate as unknown as (m: unknown) => { free(): void })(parsed);
        validated.free();
      } catch (e) {
        throw new Error(
          `Naga validation failed for ${label}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    };
    validate(
      'forgeax::proc-studio-env',
      [fullscreenVs, GPU_TEXTURE_BUILTIN_FILTERS['forgeax::proc-studio-env'] as string].join('\n'),
    );
    validate(
      'runtime-inline-uv-location0',
      [
        fullscreenVs,
        '@fragment fn fs_uv(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> { return vec4<f32>(uv, 0.5, 1.0); }',
      ].join('\n'),
    );
    validate('env-equirect-to-cube', RENDER_WGSL_ASSETS['ecs/gpu-texture/env-equirect-to-cube']);
    validate('env-cube-prefilter', RENDER_WGSL_ASSETS['ecs/gpu-texture/env-cube-prefilter']);
    validate('env-cube-to-pmrem2d', RENDER_WGSL_ASSETS['ecs/gpu-texture/env-cube-to-pmrem2d']);
  });

  it('bakes single 2D RGBA and linear scalar textures via GpuTextures.bake2D and GpuTextures.bakeScalar and validates WGSL via Naga', async () => {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);

    const decal = GpuTextures.bake2D(assets, {
      width: 256,
      height: 128,
      format: 'rgba8unorm-srgb',
      addressMode: 'clamp-to-edge',
      params: { gain: 1.2, tint: [1.0, 0.85, 0.6] },
      wgsl: /* wgsl */ `
        let d = length(uv - vec2<f32>(0.5));
        let n = procFbm2Tile(uv, vec2<f32>(4.0), 3u, 1.0);
        let a = smoothstep(0.48, 0.12, d) * (0.6 + 0.4 * n);
        return vec4<f32>(params.tint * params.gain, a);
      `,
    }).unwrap();
    expect(decal.handle).toBe(decal.texture);
    expect(decal.sampler).toBeDefined();
    const decalTex = assets.read(decal.texture).unwrap();
    expect(decalTex.format).toBe('rgba8unorm-srgb');
    expect(decalTex.colorSpace).toBe('srgb');
    expect(decalTex.shape.extent).toEqual({ width: 256, height: 128 });
    expect(decalTex.mips).toEqual({ kind: 'generate' });
    const decalSamplerHandle = decal.sampler as AssetHandle<'sampler'>;
    const decalSampler = assets.read(decalSamplerHandle).unwrap();
    expect(decalSampler.kind).toBe('sampler');
    expect(decalSampler.addressModeU).toBe('clamp-to-edge');
    expect(decalSampler.magFilter).toBe('linear');

    const scalarMask = GpuTextures.bakeScalar(assets, {
      size: 128,
      params: { freq: 6.0, aoStrength: 0.7 },
      wgsl: /* wgsl */ `
        let n = procFbm2Tile(uv, vec2<f32>(params.freq), 4u, 2.0);
        return mix(0.2, 1.0, n) * params.aoStrength;
      `,
    }).unwrap();
    const scalarTex = assets.read(scalarMask.texture).unwrap();
    expect(scalarTex.format).toBe('rgba8unorm');
    expect(scalarTex.colorSpace).toBe('linear');
    expect(scalarTex.mips).toEqual({ kind: 'generate' });
    const scalarGen = assets.read(scalarMask.generator).unwrap();
    const scalarPass = scalarGen.passes[0] as TextureGenerationRasterPass;
    expect(scalarPass.program.wgsl).toContain('vec4<f32>(_fx_v, _fx_v, _fx_v, _fx_v)');
    expect(scalarPass.program.wgsl).toContain('clamp(');

    // Float scalar format stays unclamped; r32float defaults to mips: none + nearest sampler.
    const r32 = GpuTextures.bakeScalar(assets, {
      size: 64,
      format: 'r32float',
      wgsl: 'fn fs_scalar(uv: vec2<f32>) -> f32 { return uv.x * 4.0; }',
    }).unwrap();
    expect(assets.read(r32.texture).unwrap().mips).toEqual({ kind: 'none' });
    expect(assets.read(r32.sampler as AssetHandle<'sampler'>).unwrap().magFilter).toBe('nearest');
    expect(
      (assets.read(r32.generator).unwrap().passes[0] as TextureGenerationRasterPass).program.wgsl,
    ).not.toContain('clamp(');

    // Caller-supplied sampler is preserved and NOT disposed by result.dispose().
    const sharedSampler = assets.create({ kind: 'sampler', addressModeU: 'repeat' }).unwrap();
    const borrowed = GpuTextures.bake2D(assets, {
      size: 32,
      sampler: sharedSampler,
      wgsl: 'return vec4<f32>(uv, 0.0, 1.0);',
    }).unwrap();
    expect(borrowed.sampler).toBe(sharedSampler);
    borrowed.dispose();
    expect(assets.read(sharedSampler).ok).toBe(true);
    assets.release(sharedSampler);

    // Bare registry without sampler decoder still bakes cleanly with sampler omitted.
    const bareAssets = new AssetRegistry();
    const bareTex = GpuTextures.bakeScalar(bareAssets, {
      size: 32,
      wgsl: 'return uv.x;',
    }).unwrap();
    expect(bareTex.sampler).toBeUndefined();
    bareTex.dispose();

    // Naga validation on composed bake2D and bakeScalar WGSL (including procedural_v1 injection).
    const wasm = await ensureReady();
    const fullscreenVs = RENDER_WGSL_ASSETS['ecs/gpu-texture/fullscreen-vertex'];
    const procRe = /\bproc[A-Z]\w*\b|\bProc(?:Voronoi|Tile)\b/;
    const validate = (label: string, raw: string) => {
      const parts = [fullscreenVs];
      if (procRe.test(raw)) parts.push(PROCEDURAL_V1_WGSL);
      parts.push(raw);
      try {
        const parsed = wasm.parse(parts.join('\n'));
        const validated = (wasm.validate as unknown as (m: unknown) => { free(): void })(parsed);
        validated.free();
      } catch (e) {
        throw new Error(
          `Naga validation failed for ${label}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    };
    validate(
      'bake2D',
      (assets.read(decal.generator).unwrap().passes[0] as TextureGenerationRasterPass).program
        .wgsl as string,
    );
    validate('bakeScalar', scalarPass.program.wgsl as string);
    validate(
      'bakeScalar-r32float',
      (assets.read(r32.generator).unwrap().passes[0] as TextureGenerationRasterPass).program
        .wgsl as string,
    );

    // Dispose releases texture, owned sampler, and generator idempotently.
    decal.dispose();
    decal.dispose();
    expect(assets.read(decal.texture).ok).toBe(false);
    expect(assets.read(decalSamplerHandle).ok).toBe(false);
    expect(assets.read(decal.generator).ok).toBe(false);
    scalarMask.dispose();
    r32.dispose();

    // Validation rejections.
    expect(GpuTextures.bake2D(assets, { size: 0, wgsl: 'return vec4<f32>(1.0);' }).ok).toBe(false);
    expect(GpuTextures.bake2D(assets, { size: 64, wgsl: '   ' }).ok).toBe(false);
    expect(
      GpuTextures.bakeScalar(assets, {
        size: 64,
        format: 'rgba8unorm-srgb' as unknown as 'rgba8unorm',
        wgsl: 'return 0.5;',
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakeScalar(assets, {
        size: 64,
        params: { _textureSize: [1, 1] },
        wgsl: 'return 0.5;',
      }).ok,
    ).toBe(false);

    // Alpha-coverage-preserving GPU mip policy on bake2D and bakePbr.
    const frond = GpuTextures.bake2D(assets, {
      width: 128,
      height: 256,
      format: 'rgba8unorm-srgb',
      alphaCoverageThreshold: 0.42,
      wgsl: 'return vec4<f32>(0.25, 0.55, 0.12, step(0.85, fract(uv.x * 16.0)));',
    }).unwrap();
    const frondGen = assets.read(frond.generator).unwrap();
    expect(frondGen.outputs.tex?.mips).toEqual({ kind: 'generate', alphaCoverageThreshold: 0.42 });
    frond.dispose();

    const pbrCutout = GpuTextures.bakePbr(assets, {
      size: 128,
      ao: false,
      curvature: false,
      toksvigMips: false,
      alphaCoverageThreshold: 0.4,
      heightWgsl:
        'fn fs_height(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(0.5, 1.0, 0.0, 0.0); }',
      colorizeWgsl: /* wgsl */ `
        fn fs_pbr_alpha(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrAlphaOut {
          return GpuPbrAlphaOut(vec4<f32>(0.2, 0.55, 0.14, step(0.8, fract(uv.x * 12.0))), ao, 0.48, 0.0);
        }
      `,
    }).unwrap();
    expect(assets.read(pbrCutout.generator).unwrap().outputs.albedo?.mips).toEqual({
      kind: 'generate',
      alphaCoverageThreshold: 0.4,
    });
    pbrCutout.dispose();

    // Reject invalid alphaCoverageThreshold combinations.
    expect(
      GpuTextures.bake2D(assets, {
        size: 64,
        alphaCoverageThreshold: 0,
        wgsl: 'return vec4<f32>(1.0);',
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bake2D(assets, {
        size: 64,
        mips: false,
        alphaCoverageThreshold: 0.42,
        wgsl: 'return vec4<f32>(1.0);',
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bake2D(assets, {
        size: 64,
        format: 'r8unorm',
        alphaCoverageThreshold: 0.42,
        wgsl: 'return vec4<f32>(1.0);',
      }).ok,
    ).toBe(false);
    expect(
      GpuTextures.bakePbr(assets, {
        size: 128,
        alphaCoverageThreshold: 1.0,
        heightWgsl: SAMPLE_HEIGHT_WGSL,
        colorizeWgsl: SAMPLE_COLORIZE_WGSL,
      }).ok,
    ).toBe(false);
  });
});
