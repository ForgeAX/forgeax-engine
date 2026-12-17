// Forward Screen-Shadow Receiver & Custom Masked Prepass WGSL builders.
import {
  ALPHA_HASH_WGSL,
  PIPELINE_WGSL_ASSETS,
  PMREM_ARRAY_SAMPLING_WGSL,
} from '@forgeax/engine-shader';
import {
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_WGSL_LOD_COVERAGE,
  KERNEL_WGSL_SPECULAR_AA,
} from './shaders.js';
import {
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_SKIN_INPUTS,
  KERNEL_SKIN_MATRIX,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslTransformUv,
} from './shared-shaders.js';

const PROJ_PBR_FULL_LIB = kernelPbrLighting('textureSampleCompareLevel').replace(
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  '',
);
const PROJ_PBR_IRID_INDEX = PROJ_PBR_FULL_LIB.indexOf('fn evaluateIridescenceFresnel(');
const PROJ_PBR_BRDF_INDEX =
  PROJ_PBR_IRID_INDEX >= 0 ? PROJ_PBR_IRID_INDEX : PROJ_PBR_FULL_LIB.indexOf('fn d_ggx(');
const PROJ_PBR_BRDF_ONLY_LIB =
  PROJ_PBR_BRDF_INDEX >= 0 ? PROJ_PBR_FULL_LIB.slice(PROJ_PBR_BRDF_INDEX) : '';

const WGSL_CLIP_PLANES_GUARD = /* wgsl */ `  var _vc_any = false;
  var _vc_all = true;
  var _vc_cnt = 0u;
  if (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0) {
    let _o = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  if (dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0) {
    let _o = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    _vc_any = _vc_any || _o;
    _vc_all = _vc_all && _o;
    _vc_cnt = _vc_cnt + 1u;
  }
  for (var _fsci: u32 = 0u; _fsci < 4u; _fsci = _fsci + 1u) {
    let _fscp = u_view.clip_planes_ext[_fsci];
    if (dot(_fscp.xyz, _fscp.xyz) > 0.0) {
      let _o = dot(in.world_pos, _fscp.xyz) + _fscp.w < 0.0;
      _vc_any = _vc_any || _o;
      _vc_all = _vc_all && _o;
      _vc_cnt = _vc_cnt + 1u;
    }
  }
  if (_vc_cnt > 0u && select(_vc_any, _vc_all, u_view.clip_meta.x > 0.5)) { discard; }
  if (clippedByMaterialPlanes(in.world_pos, false)) { discard; }`;

function buildForwardMaterialStructWgsl(extraVec4: number): string {
  const extraField = extraVec4 > 0 ? `\n  extra: array<vec4<f32>, ${extraVec4}>,` : '';
  return PIPELINE_WGSL_ASSETS['forward_screen_shadow_receiver/001'].replaceAll(
    '__FX_TPL_0__',
    String(extraField),
  );
}

export interface ForwardScreenShadowReceiverCustomOptions {
  readonly skinned?: boolean | undefined;
  readonly extraVec4Count?: number | undefined;
  readonly extraGroup1BindingsWgsl?: string | undefined;
  readonly helperWgsl?: string | undefined;
  readonly vsDeformWgsl?: string | undefined;
  readonly fsSurfaceWgsl?: string | undefined;
}

export function buildForwardScreenShadowReceiverWgsl(
  custom?: ForwardScreenShadowReceiverCustomOptions,
): string {
  const matStruct = buildForwardMaterialStructWgsl(custom?.extraVec4Count ?? 0);

  const extraGroup1 = custom?.extraGroup1BindingsWgsl ? `\n${custom.extraGroup1BindingsWgsl}` : '';
  const helpers = custom?.helperWgsl ? `${custom.helperWgsl}\n` : '';
  const vsDeform = custom?.vsDeformWgsl ? `\n${custom.vsDeformWgsl}\n` : '';
  const fsSurface = custom?.fsSurfaceWgsl ? `\n${custom.fsSurfaceWgsl}\n` : '';

  // Build direct lighting loop using screen-space shadow channels and group(0) binding(12) cookie
  const rawDirectLoop = kernelPbrDirectLighting(false, true, true);
  // Replace raw directional/contact shadow sampling and add screen-space punctual shadow lookup
  const cleanedDirectLoop = rawDirectLoop
    .replace(
      'let dir_shadow = select(1.0, eval_shadow(in.world_pos, geom_n, cam_dist, in.pos.xy), in.obj_meta.x != 0u);',
      'let dir_shadow = select(1.0, select(1.0, screen_vis.r, u_view_skylight.flags.x > 0.5), in.obj_meta.x != 0u);',
    )
    .replace(
      'let dir_sh_int = decode_light_shadow_params(light.extra).x;\n        atten = mix(1.0, dir_shadow, dir_sh_int);',
      'atten = dir_shadow;\n        contact_applied = true;',
    )
    .replace(
      /else if \(\s*in\.obj_meta\.x != 0u &&\s*light\.flags_meta\.y != 0u &&\s*light\.flags_meta\.z > 0u &&\s*u_view\.light_meta\.y != 0u\s*\) \{[\s\S]*?\n {6}\}/,
      '',
    )
    .replace(
      /\n {6}if \(!contact_applied\) \{[\s\S]*?\n {6}\}/,
      `\n      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && shadow_idx == 0xffffffffu && !is_transparent && in.obj_meta.x != 0u) {
          atten = atten * dir_shadow;
        }
      }`,
    )
    .replace(
      '    if (atten > 0.0) {',
      `    if (kind != 0u && atten > 0.0 && in.obj_meta.x != 0u) {
      let _proj_ch = screen_shadow_channel(i);
      if (_proj_ch > 0u) {
        let _p_vis = select(
          select(screen_vis.r, screen_vis.g, _proj_ch == 2u),
          select(screen_vis.b, screen_vis.a, _proj_ch == 4u),
          _proj_ch >= 3u,
        );
        atten = atten * _p_vis;
      }
    }
    if (atten > 0.0) {`,
    )
    .replaceAll(
      'kernel_light_modulation(i, light, in.world_pos)',
      'screen_light_modulation(i, light, in.world_pos)',
    );

  return PIPELINE_WGSL_ASSETS['forward_screen_shadow_receiver/002']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(matStruct))
    .replaceAll('__FX_TPL_2__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_3__', String(extraGroup1))
    .replaceAll('__FX_TPL_4__', String(helpers))
    .replaceAll('__FX_TPL_5__', String(vsDeform))
    .replaceAll('__FX_TPL_6__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_7__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll(
      '__FX_TPL_8__',
      String(kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')),
    )
    .replaceAll('__FX_TPL_9__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_10__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_11__', String(KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_12__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_13__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_15__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_16__', String(KERNEL_WGSL_LOD_COVERAGE))
    .replaceAll('__FX_TPL_17__', String(PMREM_ARRAY_SAMPLING_WGSL))
    .replaceAll('__FX_TPL_18__', String(PROJ_PBR_BRDF_ONLY_LIB))
    .replaceAll('__FX_TPL_19__', String(fsSurface))
    .replaceAll('__FX_TPL_20__', String(WGSL_CLIP_PLANES_GUARD))
    .replaceAll('__FX_TPL_21__', String(KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG))
    .replaceAll('__FX_TPL_22__', String(cleanedDirectLoop));
}

export function buildForwardDepthPrepassCustomWgsl(
  custom?: ForwardScreenShadowReceiverCustomOptions,
): string {
  const skinned = custom?.skinned === true;
  const matStruct = buildForwardMaterialStructWgsl(custom?.extraVec4Count ?? 0);
  const extraGroup1 = custom?.extraGroup1BindingsWgsl ? `\n${custom.extraGroup1BindingsWgsl}` : '';
  const helpers = custom?.helperWgsl ? `${custom.helperWgsl}\n` : '';
  const vsDeform = custom?.vsDeformWgsl ? `\n${custom.vsDeformWgsl}\n` : '';
  return PIPELINE_WGSL_ASSETS['forward_screen_shadow_receiver/003']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(matStruct))
    .replaceAll('__FX_TPL_2__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_3__', String(extraGroup1))
    .replaceAll(
      '__FX_TPL_4__',
      String(
        skinned
          ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;'
          : '',
      ),
    )
    .replaceAll('__FX_TPL_5__', String(helpers))
    .replaceAll('__FX_TPL_6__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_7__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_8__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_9__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_10__', String(vsDeform))
    .replaceAll('__FX_TPL_11__', String(skinned ? 'skin_mat' : 'obj.world'))
    .replaceAll('__FX_TPL_12__', String(WGSL_CLIP_PLANES_GUARD));
}

export const WGSL_FORWARD_SCREEN_SHADOW_RECEIVER = buildForwardScreenShadowReceiverWgsl();

// ---------------------------------------------------------------------------
// Authoritative Route A (#5368) — Reverse-Z 3-Array Shadow Projection + Inline HDRP SSAO
// Exact port of `7122a08ab8~1:packages/shader/src/forward-directional-shadow.wgsl`
// and `9f09ae2490~1:packages/render/src/pipeline/forward-directional-shadow.ts`
// ready for Phase 2 BCD-Core & Wave D 3-typed-array shadow bindings.
// ---------------------------------------------------------------------------
