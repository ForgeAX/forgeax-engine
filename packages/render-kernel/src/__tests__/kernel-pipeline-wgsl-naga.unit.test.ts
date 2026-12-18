import { ensureReady } from '@forgeax/engine-render-wasm';
import {
  buildKernel4BglCustomSurfaceWgsl,
  stripUnsupportedForwardExtrasWgsl,
  stripUnsupportedPointShadowCubeArrayWgsl,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_UNIFORM_PBR,
} from '@forgeax/engine-shader';
import {
  buildStandardMaterial4BglWgsl,
  type StandardMaterialShaderPass,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';

describe('Cutover #2A: Rust naga validation of Wave E StandardMaterial passes & #6008 directOutput WGSL', () => {
  it('preserves #6008 directOutput toneMapped bypass and non-premul transparent alpha guard across unlit, lit, and uniform fallback WGSL', () => {
    const customUnlit = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      unlit: true,
      fsSurfaceWgsl: 'base = vec3<f32>(1.0);',
    });
    expect(customUnlit).toContain('let unlit_skip_tm = (mat_flags & 262144u) != 0u');
    expect(customUnlit).toContain(
      'let unlit_direct_premul_mask = select(unlit_direct_flags, unlit_direct_flags & ~4u, is_transparent && !is_premul);',
    );
    expect(WGSL_KERNEL_4BGL_PBR).toContain('let skip_direct_tm = (mat_flags & 262144u) != 0u');
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'let direct_premul_mask = select(direct_flags, direct_flags & ~4u, is_transparent && !is_premul);',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('let fb_skip_tm = (mat_flags & 262144u) != 0u');
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain(
      'let fb_eff_direct_params = select(u_scene.direct_output_params, vec4<f32>(1.0, u_scene.direct_output_params.yzw), fb_skip_tm);',
    );
  });

  it('parses and validates all 7 StandardMaterial4Bgl passes and shading-model permutations via Rust naga', async () => {
    const wasm = await ensureReady();
    const passes: readonly StandardMaterialShaderPass[] = [
      'forward',
      'forward-screen-shadow',
      'deferred-gbuffer-full',
      'deferred-gbuffer-compact',
      'depth-prepass',
      'velocity',
      'shadow-caster',
    ];
    const failures: string[] = [];

    const validateWgsl = (label: string, code: string) => {
      expect(code, label).not.toContain('__FX_TPL_');
      try {
        const parsed = wasm.parse(code);
        const validated = (wasm.validate as unknown as (m: unknown) => { free(): void })(parsed);
        validated.free();
      } catch (err) {
        failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    for (const pass of passes) {
      validateWgsl(`tier0/${pass}`, buildStandardMaterial4BglWgsl({ pass }).wgsl);
      validateWgsl(
        `tier1-skinned/${pass}`,
        buildStandardMaterial4BglWgsl({
          pass,
          skinned: true,
          tangentFrame32: true,
          vertexColors: true,
          maxUvChannel: 3,
          clearcoat: 0.8,
          sheen: 0.5,
          anisotropy: 0.4,
          iridescence: 0.6,
          transmission: 0.3,
          alphaMode: 'mask',
          hasLocalClippingPlanes: true,
        }).wgsl,
      );
    }

    for (const shadingModel of [
      'default-lit',
      'clear-coat',
      'cloth',
      'hair',
      'eye',
      'subsurface',
      'preintegrated-skin',
      'thin-translucent',
      'toon',
      'matcap',
      'unlit',
    ] as const) {
      validateWgsl(
        `model/${shadingModel}`,
        buildStandardMaterial4BglWgsl({ pass: 'forward', shadingModel }).wgsl,
      );
    }

    const fwdWaveE = buildStandardMaterial4BglWgsl({ pass: 'forward' }).wgsl;
    validateWgsl('wave-e/strip-forward-extras', stripUnsupportedForwardExtrasWgsl(fwdWaveE));
    validateWgsl('wave-e/strip-point-shadow', stripUnsupportedPointShadowCubeArrayWgsl(fwdWaveE));
    expect(failures).toEqual([]);
  }, 30_000);
});
