import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildKernel4BglCustomSurfaceWgsl, buildKernel4BglPbrWgsl } from '../kernel/index.js';
import { composeWgslModules, preprocessWgsl } from '../wgsl-slice-helpers.js';

const TEST_SHADING_MODEL_WGSL = /* wgsl */ `
struct KernelShadingModelState {
  dirAccum: vec3<f32>,
  tint: vec3<f32>,
};

fn shadingModelEvaluateVertex(
  localPos: vec3<f32>,
  worldPosIn: vec3<f32>,
  worldNormalIn: vec3<f32>,
  tangent: vec4<f32>,
  vAlpha: f32,
  hasVColor: bool,
  objWorld: mat4x4<f32>,
  objParams1: vec4<f32>,
  out: ptr<function, VsOut>,
) {
  let _unused = tangent.x + vAlpha + select(0.0, 1.0, hasVColor) + objWorld[0].x + objParams1.x;
  (*out).sm_v0 = vec4<f32>(localPos + worldPosIn * 0.0 + worldNormalIn * 0.0, _unused * 0.0);
}

fn shadingModelEvaluateSurface(
  sm: ptr<function, KernelShadingModelState>,
  in: VsOut,
  matUv: vec2<f32>,
  vCol: vec3<f32>,
  vA: f32,
  isFront: bool,
) -> KernelShadingSurface {
  (*sm).dirAccum = vec3<f32>(0.0);
  (*sm).tint = vec3<f32>(0.1, 0.3, 0.5) * select(0.5, 1.0, isFront) + vec3<f32>(matUv.x * 0.0 + vCol.x * 0.0 + vA * 0.0 + in.sm_v0.w);
  return KernelShadingSurface(
    true,
    (*sm).tint,
    normalize(in.world_n),
    0.08,
    0.0,
    vec3<f32>(0.02),
    1.0,
    1.0,
    vec3<f32>(0.0),
    1.0,
  );
}

fn shadingModelPrepareDirectLighting(
  sm: ptr<function, KernelShadingModelState>,
  n: vec3<f32>,
  v: vec3<f32>,
) {
  (*sm).dirAccum = vec3<f32>(max(dot(n, v), 0.0) * 0.0);
}

fn shadingModelOnDirectionalLight(
  sm: ptr<function, KernelShadingModelState>,
  l: vec3<f32>,
  radiance: vec3<f32>,
) {
  (*sm).dirAccum += radiance * (0.25 + l.y * 0.0);
}

fn shadingModelSamplePlanarReflection(
  sm: ptr<function, KernelShadingModelState>,
  worldPos: vec3<f32>,
  n: vec3<f32>,
  v: vec3<f32>,
  camDist: f32,
  roughness: f32,
  isFront: bool,
) -> vec4<f32> {
  let _unused = (*sm).tint.x * 0.0 + camDist * 0.0;
  return select(
    vec4<f32>(0.0),
    samplePlanarReflection(u_planar_reflection, t_planar_reflection, s_env_cube, worldPos, n, v, roughness),
    isFront,
  );
}

fn shadingModelResolveIndirect(
  sm: ptr<function, KernelShadingModelState>,
  ctx: KernelShadingIndirectInput,
  sky: KernelIblLighting,
) -> KernelIblLighting {
  let _unused = (*sm).tint.x * 0.0 + ctx.ndotv * 0.0;
  return sky;
}

fn shadingModelFinishLighting(
  sm: ptr<function, KernelShadingModelState>,
  in: VsOut,
  n: vec3<f32>,
  v: vec3<f32>,
  f0Dielectric: vec3<f32>,
  dielectricF90: f32,
  surfaceDfg: vec2<f32>,
  outgoingLit: vec3<f32>,
) -> vec3<f32> {
  let _unused = in.pos.x * 0.0 + n.y * 0.0 + v.y * 0.0 + f0Dielectric.x * 0.0 + dielectricF90 * 0.0 + surfaceDfg.x * 0.0;
  return outgoingLit + (*sm).dirAccum + vec3<f32>(_unused);
}
`;

const TEST_MRT_OUTPUT_WGSL = /* wgsl */ `
struct KernelShadingOutput {
  @location(0) color: vec4<f32>,
  @location(1) aux: u32,
};

fn shadingModelPackOutput(
  sm: ptr<function, KernelShadingModelState>,
  in: VsOut,
  n: vec3<f32>,
  roughness: f32,
  litOut: vec3<f32>,
  alpha: f32,
) -> KernelShadingOutput {
  let aux = u32(saturate(roughness + n.y * 0.0 + in.pos.x * 0.0 + (*sm).tint.x * 0.0) * 255.0);
  return KernelShadingOutput(vec4<f32>(litOut, alpha), aux);
}
`;

describe('Kernel4BglCustomSurfaceOptions macro-driven ShadingModel contracts', () => {
  it('drives vertex/surface/directional/planar/indirect/finish/output stages via defines and typed WGSL without affecting standard PBR', async () => {
    const baseDefines = [
      'KERNEL_SHADING_MODEL',
      'KERNEL_NON_METAL',
      'KERNEL_OPAQUE_SURFACE',
      'KERNEL_NO_SPECULAR_AA',
      'KERNEL_NO_FORWARD_QUANTIZATION',
      'KERNEL_ALLOW_BACKLIT_DIRECT',
      'KERNEL_SM_V0',
      'KERNEL_SM_VERTEX',
      'KERNEL_SM_DIRECT_PRE_LOOP',
      'KERNEL_SM_DIR_LIGHT',
      'KERNEL_SM_PLANAR_REFLECTION',
      'KERNEL_SM_INDIRECT',
      'KERNEL_SM_FINISH',
    ];
    const forwardWgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 1,
      customGroup1BindingsWgsl: '@group(1) @binding(1) var t_custom: texture_2d<f32>;',
      standardPbrOnly: true,
      nonMetal: true,
      specularAa: false,
      opaqueSurface: true,
      inlineSsr: false,
      skipAlphaClip: true,
      noTransparentAerial: true,
      allowBacklitDirectLighting: true,
      shadingModel: {
        defines: new Set(baseDefines),
        moduleWgsl: TEST_SHADING_MODEL_WGSL,
      },
    });

    expect(forwardWgsl).toContain('const metallic = 0.0;');
    expect(forwardWgsl).toContain('shadingModelEvaluateVertex(');
    expect(forwardWgsl).toContain('shadingModelEvaluateSurface(');
    expect(forwardWgsl).toContain('shadingModelPrepareDirectLighting(');
    expect(forwardWgsl).toContain('shadingModelSamplePlanarReflection(');
    expect(forwardWgsl).toContain('shadingModelResolveIndirect(');
    expect(forwardWgsl).toContain('shadingModelFinishLighting(');
    expect(forwardWgsl).not.toContain('unitNormalSpread(geom_n)');
    expect(forwardWgsl).not.toContain('_rp_base.a > 0.0 && metallic > 0.0');
    expect(forwardWgsl).not.toContain('(u_view.view_flags.x & 1024u) != 0u');
    expect(forwardWgsl).not.toContain('if (!skip_fog && is_transparent)');
    expect(forwardWgsl).not.toContain('apply_volumetric_fog_3d(hdr,');

    const fsIdx = forwardWgsl.indexOf('@fragment');
    const fsBody = forwardWgsl.slice(fsIdx);
    const localLoopStart = fsBody.indexOf('let kind = light.flags_meta.x;');
    expect(localLoopStart).toBeGreaterThan(0);
    expect(fsBody.slice(0, localLoopStart)).toContain(
      'shadingModelOnDirectionalLight(&sm, l, radiance);',
    );
    expect(fsBody.slice(localLoopStart)).not.toContain('shadingModelOnDirectionalLight(');
    expect(fsBody.match(/shadingModelSamplePlanarReflection\(/g)).toHaveLength(1);

    // MRT custom output via KERNEL_SM_CUSTOM_OUTPUT + quantization enabled without KERNEL_NO_FORWARD_QUANTIZATION
    const mrtQuantWgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 1,
      customGroup1BindingsWgsl: '@group(1) @binding(1) var t_custom: texture_2d<f32>;',
      standardPbrOnly: true,
      nonMetal: true,
      opaqueSurface: true,
      hdrOnlyOutput: true,
      unfoggedOpaque: true,
      inlineSsr: false,
      skipAlphaClip: true,
      noTransparentAerial: true,
      shadingModel: {
        defines: new Set([
          ...baseDefines.filter((d) => d !== 'KERNEL_NO_FORWARD_QUANTIZATION'),
          'KERNEL_SM_CUSTOM_OUTPUT',
          'KERNEL_HDR_ONLY_OUTPUT',
          'KERNEL_NO_VIEW_FOG',
        ]),
        moduleWgsl: `${TEST_SHADING_MODEL_WGSL}\n${TEST_MRT_OUTPUT_WGSL}`,
      },
    });
    expect(mrtQuantWgsl).toContain('-> KernelShadingOutput');
    expect(mrtQuantWgsl).toContain(
      'return shadingModelPackOutput(&sm, in, n, roughness, lit_out, direct_out.a);',
    );
    expect(mrtQuantWgsl).toContain('(u_view.view_flags.x & 1024u) != 0u');
    expect(mrtQuantWgsl).not.toContain('metallic = round(metallic');

    // Standard PBR remains completely unaffected
    const stdPbr = buildKernel4BglPbrWgsl();
    expect(stdPbr).toContain('eval_scene_reflection_probes(in.world_pos, n, 1.0)');
    expect(stdPbr).toContain('unitNormalSpread(geom_n)');
    expect(stdPbr).toContain('(u_view.view_flags.x & 1024u) != 0u');
    expect(stdPbr).toContain('if (!skip_fog && is_transparent)');
    expect(stdPbr).toContain('apply_volumetric_fog_3d(hdr, in.pos.xy, in.world_pos, is_additive)');
    expect(stdPbr).not.toContain('shadingModelEvaluateSurface(');

    const compilerPath = resolve(import.meta.dirname, '../../../shader-compiler/dist/index.mjs');
    const { compileShader } = (await import(/* @vite-ignore */ compilerPath)) as {
      compileShader: (
        source: string,
        opts: { id: string },
      ) => Promise<{ ok: boolean; error?: unknown }>;
    };
    for (const [label, wgsl] of [
      ['shading-model-forward', forwardWgsl],
      ['shading-model-mrt-quant', mrtQuantWgsl],
    ] as const) {
      const res = await compileShader(wgsl, { id: `test::shading-model::${label}` });
      expect(res.ok, `${label} failed Naga: ${JSON.stringify(res.error)}`).toBe(true);
    }

    // All new ShadingModel WGSL assets must be pure WGSL + #ifdef with zero __FX_TPL_ placeholders
    for (const asset of [
      'shading-model-contract.wgsl',
      'shading-model-head.wgsl',
      'shading-model-varyings.wgsl',
    ]) {
      const src = readFileSync(
        new URL(`../kernel/pipeline-assets/core/${asset}`, import.meta.url),
        'utf8',
      );
      expect(src).not.toContain('__FX_TPL_');
      expect(src).not.toContain('__FX_RTPL_');
    }
  }, 30_000);

  it('supports composeWgslModules and preprocessWgsl with #ifdef/#elif/#else, const hoisting above enable, and whole-word macros', () => {
    const composed = composeWgslModules(
      [
        'enable f16;\n@group(0) @binding(BIND_SLOT) var t_in: texture_2d<f32>;',
        `#ifdef USE_FAST\nfn mode() -> u32 { return 1u; }\n#elif USE_MEDIUM\nfn mode() -> u32 { return 2u; }\n#else\nfn mode() -> u32 { return 3u; }\n#endif`,
      ],
      {
        defines: { USE_MEDIUM: true },
        constants: { WG_SIZE: '64u' },
        macros: { BIND_SLOT: 3 },
      },
    );
    expect(composed.startsWith('enable f16;\nconst WG_SIZE = 64u;\n')).toBe(true);
    expect(composed).toContain('@group(0) @binding(3) var t_in: texture_2d<f32>;');
    expect(composed).toContain('return 2u;');
    expect(composed).not.toContain('return 1u;');
    expect(composed).not.toContain('return 3u;');
    expect(
      preprocessWgsl('fn f() -> u32 { return MACRO_A + MACRO_AB; }', { macros: { MACRO_A: 7 } }),
    ).toBe('fn f() -> u32 { return 7 + MACRO_AB; }');
  });
});
