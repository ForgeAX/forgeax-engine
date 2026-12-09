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

const PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL = /* wgsl */ `
struct PrevObjectTemporalGpu {
  prev_world: mat4x4<f32>,
  bounds_min: vec4<f32>,
  bounds_max: vec4<f32>,
  temporal_meta: vec4<u32>,
};

struct TemporalViewUniform {
  curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  temporal_projection: vec4<f32>,
};
`;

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

  return /* wgsl */ `${emitPrimitiveIndex ? 'enable primitive_index;\n' : ''}
${KERNEL_STANDARD_VIEW_UNIFORM}
${PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL}
${bindings}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
@group(3) @binding(1) var<storage, read> s_prev_objects: array<PrevObjectTemporalGpu>;
@group(3) @binding(2) var<uniform> u_temporal_view: TemporalViewUniform;
@group(3) @binding(7) var<storage, read> visibleSurfaceRows: array<u32>;

${vertexWgsl}

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}

${untextured ? '' : KERNEL_WGSL_PERTURB_NORMAL_ARB}

${KERNEL_WGSL_HDR_GUARD}

${KERNEL_WGSL_SPECULAR_AA}

${KERNEL_WGSL_ALPHA_HASH}

${KERNEL_MATERIAL_CLIP_HELPER}

${KERNEL_WGSL_STANDARD_GBUFFER}

${SCENE_TEMPORAL_WGSL}

${SURFACE_GEOMETRY_NORMAL_WGSL}

struct DeferredVisibleSurfaceGBufferOut {
  @location(0) hdr_emissive: vec4<f32>,
  @location(1) normal_packed: vec2<u32>,
  @location(2) specular_packed: u32,
  @location(3) albedo_packed: u32,
  @location(4) context_packed: vec2<u32>,
  @location(5) receiver_packed: vec2<u32>,
  @location(6) visible_surface: vec4<u32>,
  @location(7) temporal: vec4<f32>,
};

@fragment
fn ${entryPoint}(${fragParams}) -> DeferredVisibleSurfaceGBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  // Freeze triangle geometric normal before clipping or alpha discard so authored
  // shading normals never tilt the visible-surface geometric normal.
  let raw_tri_geom = surfaceGeometryNormal(dpos_dx, dpos_dy, vec3<f32>(0.0));
  let tri_geom_n = raw_tri_geom * select(-1.0, 1.0, is_front);
  let vs_valid = in.vs_meta.x != 0u && dot(raw_tri_geom, raw_tri_geom) > 0.0;
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
${textureSamplingBlock}
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
${normalPerturbBlock}
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.61803398875);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  let lod_fade = bitcast<f32>(in.obj_meta.z);
  if (lod_fade != 0.0 && abs(lod_fade) < 1.0) {
    let lod_noise = fract(52.9829189 * fract(dot(floor(in.pos.xy), vec2<f32>(0.06711056, 0.00583715))));
    if (lod_fade > 0.0 && lod_noise < lod_fade) { discard; }
    if (lod_fade < 0.0 && lod_noise >= -lod_fade) { discard; }
  }
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  if (!is_front && u_view.clip_meta.z > 0.5 && (has_cp0 || has_cp1)) {
    let d0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w;
    let d1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w;
    let use_cp0 = has_cp0 && (!has_cp1 || d0 <= d1);
    n = -normalize(select(u_view.clip_plane1.xyz, u_view.clip_plane.xyz, use_cp0));
  }
  let curr_clip_f = u_temporal_view.curr_vp * vec4<f32>(in.world_pos, 1.0);
  let temporal_out = packSceneTemporalV1WithValidity(
    curr_clip_f,
    curr_clip_f - in.clip_delta,
    u_temporal_view.temporal_projection,
    f32(in.vs_meta.y & 1u),
    (in.vs_meta.y & 2u) == 0u,
  );
  let visible_surface_out = ${visibleSurfaceExpr};
  var out: DeferredVisibleSurfaceGBufferOut;
  if ((mat_flags & 8u) != 0u) {
    out.hdr_emissive = vec4<f32>(kernel_sanitize_signed_hdr(base * u_view.camera_pos_exposure.w), alpha);
    out.normal_packed = vec2<u32>(0u, 0u);
    out.specular_packed = 0u;
    out.albedo_packed = 0u;
    out.context_packed = vec2<u32>(0u, 0u);
    out.receiver_packed = vec2<u32>(0u, 0u);
    out.visible_surface = visible_surface_out;
    out.temporal = temporal_out;
    return out;
  }
  let roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.04), normal_spread), 0.04, 1.0);
  let metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let specular_intensity = max(u_mat.physical2.z, 0.0);
  let ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = max(u_mat.physical3.rgb, vec3<f32>(0.0));
  let f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let spec_f90 = clamp(specular_intensity, 0.0, 1.0);
  let emissive = u_mat.emissive_occ.rgb * emissive_tex;
  out.hdr_emissive = vec4<f32>(kernel_sanitize_hdr(emissive * u_view.camera_pos_exposure.w), alpha);
  out.normal_packed = encodeStandardGBufferNormal(n, roughness, ao, false);
  out.specular_packed = encodeStandardReflectance(f0_dielectric, spec_f90);
  out.albedo_packed = encodeStandardReflectance(base, metallic);
  let sss_profile = pack4x8unorm(clamp(u_mat.subsurface, vec4<f32>(0.0), vec4<f32>(1.0)));
  out.context_packed = vec2<u32>(select(STANDARD_GBUFFER_NO_RECEIVE_BIT, 0u, in.obj_meta.x != 0u), sss_profile);
  let receiver_n = select(geom_n, raw_tri_geom, dot(raw_tri_geom, raw_tri_geom) > 0.0);
  out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(receiver_n), in.obj_meta.y);
  out.visible_surface = visible_surface_out;
  out.temporal = temporal_out;
  return out;
}
`;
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
