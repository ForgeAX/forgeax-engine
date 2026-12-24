import type { KernelStandardFrameInput } from '@forgeax/engine-shader/kernel-srp';
import {
  BACKGROUND_CUBE_UBO_FLOATS,
  encodeStandardViewRenderFlags,
  packBackgroundCubeUniform,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import {
  cameraPropagatesSceneAlpha,
  createStandardOutputV2ParamsBuffer,
  packStandardOutputV2Params,
  packTonemapOutputUbo,
  supportsPackedSceneHdrFormat,
  TONEMAP_OUTPUT_UBO_FLOATS,
} from '../pipeline/output-effects.js';
import {
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_ENV_BACKGROUND_CUBE,
  WGSL_KERNEL_TONEMAP_LINEAR_LDR,
  WGSL_KERNEL_TONEMAP_OUTPUT,
} from '../pipeline/shaders.js';

function makeMinimalFrameInput(
  overrides: Partial<Omit<KernelStandardFrameInput, 'objects'>> = {},
): Omit<KernelStandardFrameInput, 'objects'> {
  return {
    width: 64,
    height: 64,
    camera: {
      position: [0, 0, 5],
      viewProj: new Float32Array(16),
    },
    lights: [],
    ...overrides,
  };
}

describe('3D cubemap background skybox & non-MSAA alphaToCoverage gating', () => {
  it('WGSL_KERNEL_ENV_BACKGROUND_CUBE reconstructs world ray, applies rotation rows, samples cubemap LOD, and guards HDR', () => {
    expect(WGSL_KERNEL_ENV_BACKGROUND_CUBE).toContain('var t_bg_cube: texture_cube<f32>');
    expect(WGSL_KERNEL_ENV_BACKGROUND_CUBE).toContain('u_bg.inv_view_proj');
    expect(WGSL_KERNEL_ENV_BACKGROUND_CUBE).toContain('dot(u_bg.rot_row0.xyz, dir)');
    expect(WGSL_KERNEL_ENV_BACKGROUND_CUBE).toContain('dot(u_bg.rot_row1.xyz, dir)');
    expect(WGSL_KERNEL_ENV_BACKGROUND_CUBE).toContain('dot(u_bg.rot_row2.xyz, dir)');
    expect(WGSL_KERNEL_ENV_BACKGROUND_CUBE).toContain(
      'textureSampleLevel(t_bg_cube, s_bg, sample_dir, u_bg.params.y)',
    );
    expect(WGSL_KERNEL_ENV_BACKGROUND_CUBE).toContain('kernel_sanitize_hdr(col)');
  });

  it('packBackgroundCubeUniform packs identity/explicit rotation rows, intensity, and PMREM/raw blur LOD cleanly', () => {
    const out = new Float32Array(BACKGROUND_CUBE_UBO_FLOATS);
    const invVp = new Float32Array(16);
    invVp[0] = 1;
    invVp[5] = 2;
    invVp[10] = 3;
    invVp[15] = 4;

    packBackgroundCubeUniform(out, invVp, {});
    expect(out[0]).toBe(1);
    expect(out[5]).toBe(2);
    expect(out[10]).toBe(3);
    expect(out[15]).toBe(4);
    // Identity 3x3 rotation rows
    expect(Array.from(out.subarray(16, 28))).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    expect(out[28]).toBe(1);
    expect(out[29]).toBe(0);

    // Explicit rotation + PMREM blur (mipCount=6 -> maxSpecMip=4; UE quadratic 0.5*(1.7-0.35)*4 = 2.70)
    packBackgroundCubeUniform(out, invVp, {
      backgroundRotationRows: [0, 0, -1, 0, 1, 0, 1, 0, 0],
      backgroundIntensity: 1.5,
      backgroundBlurriness: 0.5,
      backgroundCubeMipCount: 6,
      backgroundCubePrefiltered: true,
    });
    expect(Array.from(out.subarray(16, 28))).toEqual([0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0]);
    expect(out[28]).toBeCloseTo(1.5, 5);
    expect(out[29]).toBeCloseTo(2.7, 5);

    // Non-prefiltered cubemap blur (mipCount=6 -> maxSpecMip=5; blur=0.5 -> 2.5)
    packBackgroundCubeUniform(out, invVp, {
      backgroundBlurriness: 0.5,
      backgroundCubeMipCount: 6,
      backgroundCubePrefiltered: false,
    });
    expect(out[29]).toBeCloseTo(2.5, 5);

    // Out-of-range/NaN clamps safely
    packBackgroundCubeUniform(out, invVp, {
      backgroundIntensity: -5,
      backgroundBlurriness: Number.NaN,
      backgroundCubeMipCount: 6,
    });
    expect(out[28]).toBe(0);
    expect(out[29]).toBe(0);
  });

  it('encodeStandardViewRenderFlags sets bit 7 (128) exclusively when MSAA is active', () => {
    const input = makeMinimalFrameInput();
    const noMsaa = encodeStandardViewRenderFlags(input, undefined, false, false);
    const withMsaa = encodeStandardViewRenderFlags(input, undefined, false, true);
    expect(noMsaa & 128).toBe(0);
    expect(withMsaa & 128).toBe(128);
    expect(withMsaa & ~128).toBe(noMsaa);

    const combined = encodeStandardViewRenderFlags(
      makeMinimalFrameInput({
        camera: {
          position: [0, 0, 5],
          projection: 'perspective',
          viewProj: new Float32Array(16),
          fogStartsAtMirror: true,
        },
      }),
      {
        type: 'directional',
        color: [1, 1, 1],
        intensity: 1,
        direction: [0, -1, 0],
        shadowFilter: 3,
        shadowBiasMode: 'constant',
      },
      true,
      true,
    );
    expect(combined).toBe(3 | 16 | 32 | 64 | 128);
  });

  it('gates alphaToCoverage in PBR and skinned PBR shaders on the MSAA render flag bit (128u)', () => {
    const expectedExpr =
      'let is_a2c = (mat_flags & 512u) != 0u && (u_view.view_flags.x & 128u) != 0u;';
    expect(WGSL_KERNEL_4BGL_PBR).toContain(expectedExpr);
    expect(WGSL_KERNEL_4BGL_PBR_SKINNED).toContain(expectedExpr);
  });

  it('packs UE 5.8.1 FLAG_ALPHA_CHANNEL propagateAlpha in tonemap UBO and forces opaque output alpha=1.0', () => {
    const out = new Float32Array(TONEMAP_OUTPUT_UBO_FLOATS);
    const vp = new Float32Array(16);

    packTonemapOutputUbo(out, { position: [0, 0, 5], viewProj: vp }, 0);
    expect(out[23]).toBe(0);

    packTonemapOutputUbo(
      out,
      { position: [0, 0, 5], viewProj: vp, clearColor: [0.1, 0.2, 0.3, 1.0] },
      0,
    );
    expect(out[23]).toBe(0);

    packTonemapOutputUbo(out, { position: [0, 0, 5], viewProj: vp, clearColor: [0, 0, 0, 0] }, 0);
    expect(out[23]).toBe(1);

    packTonemapOutputUbo(out, { position: [0, 0, 5], viewProj: vp, clearColor: [0, 0, 0, 0.5] }, 0);
    expect(out[23]).toBe(1);

    packTonemapOutputUbo(
      out,
      {
        position: [0, 0, 5],
        viewProj: vp,
        clearColor: [0, 0, 0, 1.0],
        outputEffects: { straightAlphaOutput: true },
      },
      0,
    );
    expect(out[23]).toBe(1);
    expect(out[35]).toBe(1);

    const v2Straight = createStandardOutputV2ParamsBuffer();
    packStandardOutputV2Params(
      v2Straight.f32,
      v2Straight.u32,
      { position: [0, 0, 5], viewProj: vp },
      { bloomIntensity: 0, tonemapCode: 0, premultipliedAlpha: false, linearGrade: false },
    );
    expect(v2Straight.f32[23]).toBe(0);
    expect(v2Straight.u32[37]).toBe(0);

    const v2Premul = createStandardOutputV2ParamsBuffer();
    packStandardOutputV2Params(
      v2Premul.f32,
      v2Premul.u32,
      { position: [0, 0, 5], viewProj: vp, clearColor: [0, 0, 0, 0] },
      { bloomIntensity: 0, tonemapCode: 0, premultipliedAlpha: true, linearGrade: true },
    );
    expect(v2Premul.f32[23]).toBe(1);
    expect(v2Premul.u32[37]).toBe(1);

    for (const wgsl of [WGSL_KERNEL_TONEMAP_OUTPUT, WGSL_KERNEL_TONEMAP_LINEAR_LDR]) {
      expect(wgsl).toContain('struct StandardOutputV2Params');
      expect(wgsl).toContain('if (output.bloom.w == 0.0) { return gradeScene(scene.rgb, bloom); }');
      expect(wgsl).toContain('if (output.bloom.w != 0.0) {');
      expect(wgsl).toContain('return vec4<f32>(saturate(encoded.rgb) * alpha, alpha);');
      expect(wgsl).toContain('if (output.policy.y != 0u) { return vec4<f32>(linear, alpha); }');
      expect(wgsl).not.toContain('u_out.grain_meta.w');
      expect(wgsl).not.toContain('u_out.barrel_meta.w');
    }
  });

  it('disallows packed rg11b10ufloat scene HDR whenever tonemap propagates alpha or targets Display P3', () => {
    const vp = new Float32Array(16);

    expect(supportsPackedSceneHdrFormat({ position: [0, 0, 5], viewProj: vp })).toBe(true);
    expect(
      supportsPackedSceneHdrFormat({
        position: [0, 0, 5],
        viewProj: vp,
        clearColor: [0.1, 0.2, 0.3, 1.0],
        outputColorSpace: 'srgb',
      }),
    ).toBe(true);

    // Transparent clearColor (default Camera.clearColor = [0, 0, 0, 0]) propagates alpha.
    expect(
      cameraPropagatesSceneAlpha({ position: [0, 0, 5], viewProj: vp, clearColor: [0, 0, 0, 0] }),
    ).toBe(true);
    expect(
      supportsPackedSceneHdrFormat({ position: [0, 0, 5], viewProj: vp, clearColor: [0, 0, 0, 0] }),
    ).toBe(false);
    expect(
      supportsPackedSceneHdrFormat({
        position: [0, 0, 5],
        viewProj: vp,
        clearColor: [0, 0, 0, 0.5],
      }),
    ).toBe(false);
    expect(
      supportsPackedSceneHdrFormat({
        position: [0, 0, 5],
        viewProj: vp,
        clearColor: [0, 0, 0, 1.0],
        outputEffects: { propagateAlpha: true },
      }),
    ).toBe(false);
    // Opaque ECS cameras set `straightAlphaOutput: true` while clearing to alpha=1.0;
    // packed `rg11b10ufloat` remains valid because sampling `.a` returns 1.0.
    expect(
      supportsPackedSceneHdrFormat({
        position: [0, 0, 5],
        viewProj: vp,
        clearColor: [0, 0, 0, 1.0],
        outputEffects: { straightAlphaOutput: true },
      }),
    ).toBe(true);
    expect(
      supportsPackedSceneHdrFormat({
        position: [0, 0, 5],
        viewProj: vp,
        clearColor: [0, 0, 0, 1.0],
        barrelDistortionStrength: 0.15,
      }),
    ).toBe(true);
    expect(
      supportsPackedSceneHdrFormat({
        position: [0, 0, 5],
        viewProj: vp,
        clearColor: [0, 0, 0, 1.0],
        outputColorSpace: 'display-p3',
      }),
    ).toBe(false);
  });
});
