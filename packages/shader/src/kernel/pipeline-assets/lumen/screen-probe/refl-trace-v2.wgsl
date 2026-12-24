
__FX_TPL_0__
__FX_TPL_1__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_hzb: texture_2d<f32>;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(5) var t_scene_color: texture_2d<f32>;
@group(0) @binding(6) var t_diffuse: texture_2d<f32>;
@group(0) @binding(7) var t_gi_prev: texture_2d<f32>;
@group(0) @binding(8) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(9) var<uniform> u_rc: RcUniforms;
@group(0) @binding(10) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(11) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(12) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(13) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(14) var s_lin: sampler;
@group(0) @binding(15) var out_refl_raw: texture_storage_2d<rgba16float, write>;
@group(0) @binding(16) var out_refl_ray: texture_storage_2d<rgba16float, write>;
@group(0) @binding(17) var<storage, read_write> refl_ctrl: array<atomic<u32>>;
@group(0) @binding(18) var<storage, read_write> refl_hwrt_rays: array<SpHwrtRay>;
@group(0) @binding(19) var t_shading_aux: texture_2d<f32>;
// Declared for LUMEN_RC_SAMPLING_WGSL parser visibility; pruned by wgpu auto-BGL when unused.
@group(0) @binding(20) var t_rc_final_rad: texture_2d<f32>;

__FX_TPL_2__

var<workgroup> wg_refl_local_cnt: atomic<u32>;
var<workgroup> wg_refl_global_base: u32;
var<workgroup> wg_pending_ray: array<SpHwrtRay, 64>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let flat = lid.y * 8u + lid.x;
  if (flat == 0u) {
    atomicStore(&wg_refl_local_cnt, 0u);
    wg_refl_global_base = 0u;
  }
  workgroupBarrier();

  let out_dims = vec2<i32>(textureDimensions(out_refl_raw));
  let tp = vec2<i32>(gid.xy);
  let in_bounds = tp.x < out_dims.x && tp.y < out_dims.y;
  let refl_enabled = u_lumen.refl_params.z > 0.5 && u_lumen.gi_params.z > 0.5;

  if (in_bounds) {
    if (!refl_enabled) {
      textureStore(out_refl_ray, tp, vec4<f32>(0.0, 0.0, 0.0, -1.0));
      textureStore(out_refl_raw, tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    } else {
      let frame_u = u32(u_lumen.screen_frame.z);
      let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
      let jit_off = refl_tile_jitter(tp, frame_u);
      let dp = min(tp * 2 + jit_off, d_dims - vec2<i32>(1));
      let depth = textureLoad(t_depth, dp, 0);
      let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
      let has_mr = mr_dims.x > 1 || mr_dims.y > 1;
      let mrp = clamp(vec2<i32>(depth_uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
      let max_rough = max(u_lumen.refl_params.y, 0.08);
      let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
      let np = clamp(vec2<i32>(depth_uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
      let raw_n4 = textureLoad(t_normal, np, 0);
      let raw_n = raw_n4.xyz;
      var roughness = select(
        clamp(raw_n4.w, 0.04, 1.0),
        clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0),
        has_mr,
      );
      // UE 5.9.0 ClearCoatCommon.ush:17-20 GetClearCoatRoughness: trace top ClearCoat layer roughness.
      let shading_model = u32(max(raw_n4.w, 0.0) + 0.5);
      if (has_mr && shading_model == 4u) {
        let aux_dims = vec2<i32>(textureDimensions(t_shading_aux, 0));
        if (aux_dims.x > 1 || aux_dims.y > 1) {
          let aux_p = clamp(vec2<i32>(depth_uv * vec2<f32>(aux_dims)), vec2<i32>(0), aux_dims - vec2<i32>(1));
          let aux = textureLoad(t_shading_aux, aux_p, 0);
          if (aux.x > 0.001) {
            roughness = clamp(aux.y, 0.04, 1.0);
          }
        }
      }

      // UE 5.8.1 LumenReflections: trace dedicated rays strictly for roughness < maxReflectionRoughness.
      if (depth <= 0.0 || roughness >= max_rough || dot(raw_n, raw_n) < 1e-4) {
        textureStore(out_refl_ray, tp, vec4<f32>(0.0, 0.0, 0.0, -1.0));
        textureStore(out_refl_raw, tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
      } else {
        let wn = select(
          normalize(raw_n),
          lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view),
          has_mr,
        );
        let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
        let view_dir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);
        let u_rnd = lumen_refl_sample_3d(tp, frame_u);

        var rd = reflect(-view_dir, wn);
        var inv_pdf = 0.0001;
        if (roughness > 0.045) {
          let onb = lumen_onb(wn);
          let v_local = vec3<f32>(dot(view_dir, onb[0]), dot(view_dir, onb[1]), max(dot(view_dir, wn), 0.01));
          let ggx = refl_sample_ggx_vndf_pdf(v_local, roughness * roughness, vec2<f32>(u_rnd.x * 0.9, u_rnd.y));
          let h_world = normalize(onb * ggx.xyz);
          rd = reflect(-view_dir, h_world);
          if (dot(rd, wn) <= 0.01) {
            rd = reflect(-view_dir, wn);
          }
          inv_pdf = clamp(1.0 / max(ggx.w, 1e-4), 1e-5, 65000.0);
        }
        rd = normalize(rd);
        textureStore(out_refl_ray, tp, vec4<f32>(rd, inv_pdf));

        let pre_exp = lumen_pre_exposure(u_lumen);
        let prev_pre_exp_corr = lumen_prev_pre_exp_corr(u_lumen);
        let origin = wp + wn * 0.012;
        let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
        let ss_dist = min(max_dist, 16.0);
        var used_ss = false;
        var traced_rad = vec3<f32>(0.0);
        var hit_dist = max_dist;
        var cleared_dist = 0.015;
        if (has_mr) {
          let ss = trace_screen_space_hzb(origin, rd, ss_dist, u_rnd.z, 24, u_lumen, t_depth, t_hzb);
          cleared_dist = ss.cleared_dist;
          if (ss.hit) {
            let snp_ss = clamp(vec2<i32>(ss.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
            let raw_sn_ss = textureLoad(t_normal, snp_ss, 0).xyz;
            let ss_hit_n = lumen_decode_normal(raw_sn_ss, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
            if (dot(raw_sn_ss, raw_sn_ss) > 1e-4 && dot(ss_hit_n, -rd) > -0.10) {
              let sc = textureSampleLevel(t_scene_color, s_lin, ss.uv, 0.0).rgb;
              let ss_hit_pos = ss.hit_pos;
              var hit_gi = vec3<f32>(0.0);
              var used_prev_gi = false;
              let hit_in_local_dirty =
                u_lumen.local_dirty_sphere.w > 0.0 &&
                length(ss_hit_pos - u_lumen.local_dirty_sphere.xyz) <= u_lumen.local_dirty_sphere.w;
              if (u_lumen.refl_params.w > 0.5 && u_lumen.pre_exposure.w < 0.5 && !hit_in_local_dirty) {
                let prev_hclip = u_lumen.prev_view_proj * vec4<f32>(ss_hit_pos, 1.0);
                if (prev_hclip.w > 1e-4) {
                  let prev_hndc = prev_hclip.xyz / prev_hclip.w;
                  let prev_huv = vec2<f32>(prev_hndc.x * 0.5 + 0.5, 0.5 - prev_hndc.y * 0.5);
                  if (prev_huv.x > 0.005 && prev_huv.x < 0.995 && prev_huv.y > 0.005 && prev_huv.y < 0.995) {
                    let g_dims_ss = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
                    let ghp_ss = clamp(vec2<i32>(prev_huv * vec2<f32>(g_dims_ss)), vec2<i32>(0), g_dims_ss - vec2<i32>(1));
                    let pg_ss = textureLoad(t_gi_geom_hist, ghp_ss, 0);
                    let exp_d_ss = max(length(ss_hit_pos - u_lumen.prev_cam_pos.xyz), 0.1);
                    if (
                      pg_ss.z > 1e-3 &&
                      abs(pg_ss.z - exp_d_ss) < exp_d_ss * 0.04 &&
                      dot(ss_hit_n, oct_decode(pg_ss.xy)) >= 0.5 &&
                      lumen_unpack_gi_frames(pg_ss.w) >= 1.0
                    ) {
                      hit_gi = textureSampleLevel(t_gi_prev, s_lin, prev_huv, 0.0).rgb * prev_pre_exp_corr;
                      used_prev_gi = true;
                    }
                  }
                }
              }
              if (!used_prev_gi) {
                hit_gi = sample_rc_sh_stoch_fast(
                  ss_hit_pos,
                  ss_hit_n,
                  -rd,
                  min(ss.hit_dist * 0.45, 0.75),
                  u_rnd,
                ).rgb * pre_exp;
              }
              let hit_albedo = textureSampleLevel(t_diffuse, s_lin, ss.uv, 0.0).rgb;
              traced_rad = sc + hit_albedo * hit_gi;
              hit_dist = ss.hit_dist;
              used_ss = true;
            }
          }
        }

        if (used_ss) {
          let fogged_ss = lumen_get_fog_on_luminance(traced_rad, origin, rd, hit_dist, true, pre_exp, u_lumen);
          textureStore(out_refl_raw, tp, vec4<f32>(lumen_clamp_ray_intensity(fogged_ss, 40.0), hit_dist));
        } else {
          let tmin = select(0.015, clamp(cleared_dist - 0.12, 0.010, max(max_dist - 0.05, 0.010)), has_mr);
          let local_idx = atomicAdd(&wg_refl_local_cnt, 1u);
          wg_pending_ray[local_idx] = SpHwrtRay(
            vec4<f32>(origin, tmin),
            vec4<f32>(rd, max_dist),
            vec4<u32>(
              u32(tp.x),
              u32(tp.y),
              pack2x16unorm(saturate(u_rnd.xy)),
              bitcast<u32>(roughness),
            ),
          );
        }
      }
    }
  }
  workgroupBarrier();

  let local_total = atomicLoad(&wg_refl_local_cnt);
  if (flat == 0u && local_total > 0u) {
    wg_refl_global_base = atomicAdd(&refl_ctrl[0], local_total);
  }
  workgroupBarrier();

  let max_rays = arrayLength(&refl_hwrt_rays);
  if (flat < local_total) {
    let dst = wg_refl_global_base + flat;
    if (dst < max_rays) {
      refl_hwrt_rays[dst] = wg_pending_ray[flat];
    }
  }
}
