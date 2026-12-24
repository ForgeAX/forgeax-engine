import { resolveTextureUploadConfig } from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import type { KernelOwnedAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM, TEXTURE_FORMAT_RGBA8_UNORM_SRGB } from '../dynamic-texture.js';
import { ok } from '../errors.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { TextureId } from '../handles.js';
import { WGSL_KERNEL_4BGL_PBR, WGSL_KERNEL_UI_OVERLAY } from '../pipeline/shaders.js';
import { KERNEL_WGSL_PBR_BRDF, kernelPbrLighting } from '../pipeline/shared-shaders.js';
import { LIGHT_RECORD_WORDS, SCENE_DELTA_HEADER_BYTES, SceneDeltaWriter } from '../scene-delta.js';

function decodePackedShadowExtra(
  z: number,
  w: number,
): {
  readonly hasExplicit: boolean;
  readonly shadowIntensity: number;
  readonly shadowBias: number;
  readonly shadowNormalBias: number;
} {
  if (z < -0.5) {
    const packed = Math.round(-z) - 1;
    return {
      hasExplicit: true,
      shadowIntensity: (packed & 511) / 511,
      shadowBias: w,
      shadowNormalBias: (packed >>> 9) * 0.0001,
    };
  }
  return {
    hasExplicit: false,
    shadowIntensity: Math.max(0, Math.min(1, z)),
    shadowBias: Number.NaN,
    shadowNormalBias: Number.NaN,
  };
}

describe('per-light shadow bias, zero hardware shadow slope bias, and 2D-array mip generation', () => {
  it('uploads unit directional vectors, including the zero fallback, without rescaling spots', () => {
    const writer = new SceneDeltaWriter();
    writer.reset(1, 0);
    const sun = {
      id: 1,
      kind: 'directional',
      color: [1, 1, 1],
      intensity: 1,
      direction: [0, -3, 4],
    } as const;
    writer.setLights([
      sun,
      { ...sun, id: 2, direction: [0, 0, 0] },
      { ...sun, id: 3, direction: [Number.NaN, 2, 3] },
      { ...sun, id: 4, kind: 'spot' },
    ]);
    const bytes = writer.finish();
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (const [row, expected] of [
      [0, -0.6, 0.8],
      [0, -1, 0],
      [0, -1, 0],
      [0, -3, 4],
    ].entries()) {
      const offset = SCENE_DELTA_HEADER_BYTES + 8 + row * LIGHT_RECORD_WORDS * 4 + 32;
      for (const [i, component] of expected.entries()) {
        expect(dv.getFloat32(offset + i * 4, true)).toBeCloseTo(component, 6);
      }
    }
  });

  it('packs per-light SpotLight shadowBias and shadowNormalBias without sharing global defaults', () => {
    const builder = new SceneDeltaWriter();
    builder.reset(1, 0);
    builder.setLights([
      {
        id: 1,
        kind: 'spot',
        position: [-5, 5, 2],
        direction: [0.3, -0.8, -0.4],
        color: [1, 0.9, 0.8],
        intensity: 65,
        castShadow: true,
        cascadeCount: 1,
        shadowBias: 0.0005,
        shadowNormalBias: 0,
        shadowIntensity: 1.0,
      },
      {
        id: 2,
        kind: 'spot',
        position: [5, 5, 2],
        direction: [-0.3, -0.8, -0.4],
        color: [0.8, 0.9, 1],
        intensity: 40,
        castShadow: true,
        cascadeCount: 2,
        shadowBias: 0.000012,
        shadowNormalBias: 0.0213,
        shadowIntensity: 0.75,
      },
      {
        id: 3,
        kind: 'spot',
        position: [0, 6, 0],
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 20,
        castShadow: true,
        cascadeCount: 3,
        shadowIntensity: 0.5,
      },
    ]);
    const bytes = builder.finish();
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const readLightExtraZW = (index: number): readonly [number, number] => {
      const base = SCENE_DELTA_HEADER_BYTES + 8 + index * LIGHT_RECORD_WORDS * 4;
      return [dv.getFloat32(base + 72, true), dv.getFloat32(base + 76, true)];
    };

    const [z0, w0] = readLightExtraZW(0);
    const s0 = decodePackedShadowExtra(z0, w0);
    expect(s0.hasExplicit).toBe(true);
    expect(s0.shadowIntensity).toBeCloseTo(1.0, 5);
    expect(s0.shadowBias).toBeCloseTo(0.0005, 7);
    expect(s0.shadowNormalBias).toBeCloseTo(0, 6);

    const [z1, w1] = readLightExtraZW(1);
    const s1 = decodePackedShadowExtra(z1, w1);
    expect(s1.hasExplicit).toBe(true);
    expect(s1.shadowIntensity).toBeCloseTo(0.75, 2);
    expect(s1.shadowBias).toBeCloseTo(0.000012, 8);
    expect(s1.shadowNormalBias).toBeCloseTo(0.0213, 4);

    const [z2, w2] = readLightExtraZW(2);
    const s2 = decodePackedShadowExtra(z2, w2);
    expect(s2.hasExplicit).toBe(false);
    expect(s2.shadowIntensity).toBeCloseTo(0.5, 5);
  });

  it('removes receiver-slope shared_overlap compensation and enforces Reverse-Z positive bias + UE 5.8.1 orthonormal aniso TBN + visible-hemisphere normal guard', () => {
    const lightingWgsl = kernelPbrLighting('textureSampleCompareLevel');
    expect(lightingWgsl).toContain('fn decode_light_shadow_params(');
    expect(lightingWgsl).not.toContain('shared_overlap');
    expect(lightingWgsl).toContain(
      'let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);',
    );
    expect(lightingWgsl).toContain('let base_depth = saturate(cmp_depth + receiver_slope_bias);');
    const typedLightingWgsl = kernelPbrLighting('textureSampleCompareLevel', {
      typedShadowArrays: true,
    });
    expect(typedLightingWgsl).toContain(
      'let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);',
    );
    expect(typedLightingWgsl).toContain(
      'shadow_biased_receiver_depth(shadow_ndc.z, 0.0, max(depth_bias, 0.0), nol) + receiver_slope_bias',
    );
    expect(KERNEL_WGSL_PBR_BRDF).toContain('let denom = x * x + y * y + ndoth * ndoth;');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let proj_b = geom_b - n * dot(geom_b, n);');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('else if (alpha <= alpha_cutoff)');
    expect(WGSL_KERNEL_4BGL_PBR).not.toContain('horizon_occ');
  });

  it('enables full per-layer GPU mipmap generation for 2D array textures', () => {
    const cfg = resolveTextureUploadConfig({
      key: 'terrain-splat-array',
      width: 64,
      height: 64,
      format: TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
      arrayLayerCount: 3,
      generateMips: true,
    });
    expect(cfg.arrayLayerCount).toBe(3);
    expect(cfg.mipLevelCount).toBe(7);
    expect(cfg.shouldGenerateMips).toBe(true);
    expect((cfg.usage & 0x10) !== 0).toBe(true); // GPU_TEX_RENDER_ATTACHMENT

    const noMips = resolveTextureUploadConfig({
      key: 'terrain-splat-nomips',
      width: 64,
      height: 64,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      arrayLayerCount: 4,
      generateMips: false,
    });
    expect(noMips.mipLevelCount).toBe(1);
    expect(noMips.shouldGenerateMips).toBe(false);

    // 3D textures still disable 2D mipgen passes.
    const tex3d = resolveTextureUploadConfig({
      key: 'volume-lut',
      width: 32,
      height: 32,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      dimension: '3d',
      arrayLayerCount: 32,
      generateMips: true,
    });
    expect(tex3d.mipLevelCount).toBe(1);
    expect(tex3d.shouldGenerateMips).toBe(false);
  });

  it('guards WGSL_KERNEL_UI_OVERLAY unpremultiply division against 0/0 and >1 overshoot', () => {
    expect(WGSL_KERNEL_UI_OVERLAY).toContain('max(c.a, 1e-4)');
    expect(WGSL_KERNEL_UI_OVERLAY).toContain('saturate(c.rgb / max(c.a, 1e-4)');
  });

  it('destroys old TemporalHistoryPool textures before allocating replacements on resize', () => {
    const events: string[] = [];
    let nextId = 1;
    const assets = {
      createTexture(desc: { readonly width: number; readonly height: number }) {
        const id = nextId++ as TextureId;
        events.push(`create:${id}:${desc.width}x${desc.height}`);
        return ok(id);
      },
      destroyTexture(id: TextureId) {
        events.push(`destroy:${id}`);
        return ok(undefined);
      },
    } as unknown as KernelOwnedAssetApi;

    const pool = new TemporalHistoryPool(assets);
    const first = pool.acquire('gtao', {
      width: 640,
      height: 360,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
    });
    expect(first.ok).toBe(true);
    events.length = 0;

    const resized = pool.acquire('gtao', {
      width: 512,
      height: 288,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
    });
    expect(resized.ok).toBe(true);
    expect(events).toEqual(['destroy:1', 'destroy:2', 'create:3:512x288', 'create:4:512x288']);
  });
});
