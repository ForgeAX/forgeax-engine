import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Deferred visible-surface (rgba32uint) + temporal velocity/reactive (rgba16float)
// G-Buffer shaders and two-phase Reverse-Z HZB GPU occlusion culling shaders.
// Consumes canonical WGSL codecs from `@forgeax/engine-shader`.

import {
  GPU_DRIVEN_OCCLUSION_CULL_WGSL,
  HZB_OCCLUSION_DOWNSAMPLE_WGSL,
  HZB_OCCLUSION_MIP0_WGSL,
  SCENE_TEMPORAL_WGSL,
  SURFACE_GEOMETRY_NORMAL_WGSL,
} from '@forgeax/engine-shader';
import {
  applyCustomGroup1Wgsl,
  buildStandardVertexWgsl,
  KERNEL_WGSL_ALPHA_HASH,
  KERNEL_WGSL_SPECULAR_AA,
  KERNEL_WGSL_STANDARD_GBUFFER,
} from './shaders.js';
import {
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelPbrBindings,
  kernelWgslTransformUv,
} from './shared-shaders.js';

/** 112 bytes/candidate: prev_world (64B) + bounds_min (16B) + bounds_max (16B) + temporal_meta (16B). */
export const VISIBLE_SURFACE_PREV_OBJ_FLOATS = 28;
export const VISIBLE_SURFACE_PREV_OBJ_BYTES = VISIBLE_SURFACE_PREV_OBJ_FLOATS * 4;

/** 144 bytes: curr_vp (64B) + prev_vp (64B) + temporal_projection (16B). */
export const VISIBLE_SURFACE_TEMPORAL_VIEW_FLOATS = 36;
export const VISIBLE_SURFACE_TEMPORAL_VIEW_BYTES = VISIBLE_SURFACE_TEMPORAL_VIEW_FLOATS * 4;

/** Maximum indirect draws handled by two-phase G-buffer HZB occlusion culling. */
export const MAX_GBUFFER_OCCLUSION_DRAWS = 4096;

export interface KernelVisibleSurfaceData {
  /** Dense 1-based visible-surface row IDs for candidates 0..N-1 (uploaded to @group(3) @binding(7)). */
  readonly visibleSurfaceRows: Uint32Array;
  /** (N + 1) * 112-byte PrevObjectTemporalGpu table (slot 0 = fallback identity, slots 1..N = candidates). */
  readonly prevObjectsBytes: Uint8Array;
  /** 144-byte TemporalViewUniform (`curr_vp`, `prev_vp`, `temporal_projection`). */
  readonly temporalViewBytes: Uint8Array;
  /** Maps KernelRenderObjectId -> 1-based candidate index (stored into SceneObjectGpu.params1.w). */
  readonly candidateByObjectId: ReadonlyMap<number, number>;
  /** True on cold start, resize, or device recovery so early occlusion pass draws conservatively. */
  readonly resetHzb?: boolean | undefined;
}

const PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL = PIPELINE_WGSL_ASSETS['deferred_visible_surface/001'];

function deferredGbufferVisibleSurfaceShader(
  skinned: boolean,
  untextured: boolean,
  usePrimitiveIndex = true,
): string {
  const bindings = untextured
    ? applyCustomGroup1Wgsl(kernelPbrBindings(skinned), {
        skinned,
        extraVec4Count: 0,
        customGroup1BindingsWgsl: '',
        fsSurfaceWgsl: '',
      })
    : kernelPbrBindings(skinned);

  const textureSamplingBlock = untextured
    ? `  let tex = vec4<f32>(1.0);
  let mr_tex = vec4<f32>(1.0);
  let occ_tex = 1.0;
  let eff_tex_a = 1.0;
  let emissive_tex = vec3<f32>(1.0);`
    : `  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;`;

  const normalPerturbBlock = untextured
    ? ''
    : `  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }`;

  const vsExtra = skinned
    ? `  out.vs_meta = vec2<u32>(0u, 3u);
  out.clip_delta = (u_temporal_view.curr_vp - u_temporal_view.prev_vp) * wp;`
    : `  let vs_cand = u32(max(obj.params1.w, 0.0) + 0.5);
  let vs_idx = select(0u, vs_cand - 1u, vs_cand > 0u);
  let vs_row = select(0u, visibleSurfaceRows[vs_idx], vs_cand > 0u);
  let prev_obj = s_prev_objects[vs_cand];
  let temporal_flags = select(0u, prev_obj.temporal_meta.x, vs_cand > 0u);
  out.vs_meta = vec2<u32>(vs_row, temporal_flags);
  let curr_clip = u_temporal_view.curr_vp * wp;
  let prev_wp = select(wp, prev_obj.prev_world * vec4<f32>(pos, 1.0), vs_cand > 0u);
  let prev_clip = u_temporal_view.prev_vp * prev_wp;
  out.clip_delta = curr_clip - prev_clip;`;

  const vertexWgsl = buildStandardVertexWgsl(skinned, {
    skinned,
    extraVec4Count: 0,
    fsSurfaceWgsl: '',
    extraVaryings: [
      { name: 'vs_meta', type: 'vec2<u32>', interpolate: 'flat' },
      { name: 'clip_delta', type: 'vec4<f32>' },
    ],
    vsExtraVaryingsWgsl: vsExtra,
  });

  const emitPrimitiveIndex = !skinned && usePrimitiveIndex;
  const entryPoint = skinned ? 'fs_gbuffer_uncovered' : 'fs_gbuffer';
  const fragParams = emitPrimitiveIndex
    ? 'in: VsOut, @builtin(front_facing) is_front: bool, @builtin(primitive_index) prim_idx: u32'
    : 'in: VsOut, @builtin(front_facing) is_front: bool';
  const visibleSurfaceExpr = skinned
    ? 'vec4<u32>(0u, 0u, 0u, 0u)'
    : `vec4<u32>(
      in.vs_meta.x,
      ${emitPrimitiveIndex ? 'prim_idx' : '0u'},
      encodeStandardNormalRoughness(tri_geom_n, 0.0),
      select(0u, select(1u, 3u, is_front), vs_valid),
    )`;

  return PIPELINE_WGSL_ASSETS['deferred_visible_surface/002']
    .replaceAll('__FX_TPL_0__', String(emitPrimitiveIndex ? 'enable primitive_index;\n' : ''))
    .replaceAll('__FX_TPL_1__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_2__', String(PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL))
    .replaceAll('__FX_TPL_3__', String(bindings))
    .replaceAll('__FX_TPL_4__', String(vertexWgsl))
    .replaceAll('__FX_TPL_5__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_6__', String(untextured ? '' : KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_7__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_8__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_9__', String(KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_10__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_11__', String(KERNEL_WGSL_STANDARD_GBUFFER))
    .replaceAll('__FX_TPL_12__', String(SCENE_TEMPORAL_WGSL))
    .replaceAll('__FX_TPL_13__', String(SURFACE_GEOMETRY_NORMAL_WGSL))
    .replaceAll('__FX_TPL_14__', String(entryPoint))
    .replaceAll('__FX_TPL_15__', String(fragParams))
    .replaceAll('__FX_TPL_16__', String(textureSamplingBlock))
    .replaceAll('__FX_TPL_17__', String(normalPerturbBlock))
    .replaceAll('__FX_TPL_18__', String(visibleSurfaceExpr));
}

export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE = deferredGbufferVisibleSurfaceShader(
  false,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED =
  deferredGbufferVisibleSurfaceShader(false, true, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID =
  deferredGbufferVisibleSurfaceShader(false, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID =
  deferredGbufferVisibleSurfaceShader(false, true, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED =
  deferredGbufferVisibleSurfaceShader(true, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED =
  deferredGbufferVisibleSurfaceShader(true, true, false);

// ---------------------------------------------------------------------------
// Two-Phase Reverse-Z HZB Occlusion Culling Compute Shaders (Single WGSL Authority)
// ---------------------------------------------------------------------------

export const WGSL_GBUFFER_HZB_MIP0 = HZB_OCCLUSION_MIP0_WGSL;
export const WGSL_GBUFFER_HZB_DOWNSAMPLE = HZB_OCCLUSION_DOWNSAMPLE_WGSL;
export const WGSL_GBUFFER_OCCLUSION_CULL = GPU_DRIVEN_OCCLUSION_CULL_WGSL;
