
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
// Bound only by cs_main_tiled (pruned from cs_main auto-BGL for full backward compatibility).
@group(0) @binding(21) var t_prev_scene_color: texture_2d<f32>;
@group(0) @binding(22) var<storage, read> s_refl_tiles: array<u32>;
// UE 5.9.0 GBufferVelocityTexture for moving-object SS hit reprojection.
@group(0) @binding(23) var t_scene_velocity: texture_2d<u32>;

__FX_TPL_2__

var<workgroup> wg_refl_local_cnt: atomic<u32>;
var<workgroup> wg_refl_global_base: u32;
var<workgroup> wg_pending_ray: array<SpHwrtRay, 64>;

// UE 5.9.0 LumenReflectionCommon.ush:202-207 (ZOrder2D for 8x8 reflection tile):
// Maps flat local thread index [0..63] to 8x8 Morton Z-order coordinates so compacted
// HWRT rays preserve 2D spatial coherence across Stage 1, Far-Field, and Stage 2.
fn refl_morton_2d_8x8(flat: u32) -> vec2<u32> {
  let x = (flat & 1u) | ((flat & 4u) >> 1u) | ((flat & 16u) >> 2u);
  let y = ((flat & 2u) >> 1u) | ((flat & 8u) >> 2u) | ((flat & 32u) >> 3u);
  return vec2<u32>(x, y);
}

fn refl_trace_core(
  tile_origin: vec2<i32>,
  lid: vec2<u32>,
  t_prev_sc: texture_2d<f32>,
  allow_prev_sc: bool,
) {
  let flat = lid.y * 8u + lid.x;
  let morton_xy = refl_morton_2d_8x8(flat);
  let tp = tile_origin + vec2<i32>(morton_xy);
  if (flat == 0u) {
    atomicStore(&wg_refl_local_cnt, 0u);
    wg_refl_global_base = 0u;
  }
  workgroupBarrier();

  let out_dims = vec2<i32>(textureDimensions(out_refl_raw));
  let in_bounds = tp.x >= 0 && tp.y >= 0 && tp.x < out_dims.x && tp.y < out_dims.y;
  let refl_enabled = u_lumen.refl_params.z > 0.5 && u_lumen.gi_params.z > 0.5;

  if (in_bounds) {
    if (!refl_enabled) {
      textureStore(out_refl_ray, tp, vec4<f32>(0.0, 0.0, 0.0, -1.0));
      textureStore(out_refl_raw, tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    } else {
      let frame_u = u32(u_lumen.screen_frame.z);
      let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
      let ds_cfg = select(u32(u_lumen.refl_extra.x + 0.5), 2u, u_lumen.refl_extra.x < 0.5);
      let is_full_res = (ds_cfg == 1u) && (out_dims.x == d_dims.x && out_dims.y == d_dims.y);
      let skip_denoise = (u32(max(u_lumen.refl_extra.w, 0.0) + 0.5) & 4u) != 0u;
      let jit_off = select(refl_tile_jitter(tp, frame_u), vec2<i32>(0, 0), is_full_res || skip_denoise);
      let dp = select(
        min(tp * 2 + jit_off, d_dims - vec2<i32>(1)),
        min(tp, d_dims - vec2<i32>(1)),
        is_full_res,
      );
      let depth = textureLoad(t_depth, dp, 0);
      let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
      let has_mr = mr_dims.x > 1 || mr_dims.y > 1;
      let mrp = clamp(vec2<i32>(depth_uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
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
      let is_foliage = has_mr && (shading_model == LUMEN_SM_TWO_SIDED_FOLIAGE);
      if (has_mr && shading_model == LUMEN_SM_CLEAR_COAT) {
        let aux_dims = vec2<i32>(textureDimensions(t_shading_aux, 0));
        if (aux_dims.x > 1 || aux_dims.y > 1) {
          let aux_p = clamp(vec2<i32>(depth_uv * vec2<f32>(aux_dims)), vec2<i32>(0), aux_dims - vec2<i32>(1));
          let aux = textureLoad(t_shading_aux, aux_p, 0);
          if (aux.x > 0.001) {
            roughness = clamp(aux.y, 0.04, 1.0);
          }
        }
      }
      // UE 5.9.0 LumenReflections.cpp:120-124 MaxRoughnessToTraceForFoliage.
      let base_max_rough = max(u_lumen.refl_params.y, 0.08);
      let refl_max_rough_foliage = select(
        min(base_max_rough, max(u_lumen.refl_extra.z, 0.0)),
        base_max_rough,
        u_lumen.refl_extra.x < 0.5 && u_lumen.refl_extra.z <= 0.0,
      );
      let max_rough = select(base_max_rough, refl_max_rough_foliage, is_foliage);

      // UE 5.9.0 LumenReflections: trace dedicated rays strictly for roughness < maxReflectionRoughness.
      if (depth <= 0.0 || roughness >= max_rough || dot(raw_n, raw_n) < 1e-4) {
        textureStore(out_refl_ray, tp, vec4<f32>(0.0, 0.0, 0.0, -1.0));
        textureStore(out_refl_raw, tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
      } else {
        let wn = select(
          lumen_safe_normalize(raw_n, vec3<f32>(0.0, 1.0, 0.0)),
          lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view),
          has_mr,
        );
        let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
        let cam_vec = u_lumen.cam_pos_maxdist.xyz - wp;
        let cam_dist = max(length(cam_vec), 0.05);
        let view_dir = cam_vec / cam_dist;
        let u_rnd = lumen_refl_sample_3d(tp, frame_u);

        let refl_flags_u = u32(max(u_lumen.refl_extra.w, 0.0) + 0.5);
        let skip_denoise = (refl_flags_u & LUMEN_REFL_FLAG_SKIP_DENOISE) != 0u;
        var rd = reflect(-view_dir, wn);
        var inv_pdf = 0.0001;
        if (!skip_denoise && roughness > 0.045) {
          let onb = lumen_onb(wn);
          let v_local = vec3<f32>(dot(view_dir, onb[0]), dot(view_dir, onb[1]), max(dot(view_dir, wn), 0.01));
          let ggx = refl_sample_ggx_vndf_pdf(v_local, roughness * roughness, vec2<f32>(u_rnd.x * 0.9, u_rnd.y));
          let h_world = lumen_safe_normalize(onb * ggx.xyz, wn);
          rd = reflect(-view_dir, h_world);
          if (dot(rd, wn) <= 0.01) {
            rd = reflect(-view_dir, wn);
          }
          inv_pdf = clamp(1.0 / max(ggx.w, 1e-4), 1e-5, 65000.0);
        }
        rd = lumen_safe_normalize(rd, wn);
        textureStore(out_refl_ray, tp, vec4<f32>(rd, inv_pdf));

        let pre_exp = lumen_pre_exposure(u_lumen);
        let prev_pre_exp_corr = lumen_prev_pre_exp_corr(u_lumen);
        // Pixel-footprint scaled normal bias prevents distant depth-quantization self-intersections.
        let px_footprint = cam_dist / max(min(u_lumen.screen_frame.x, u_lumen.screen_frame.y), 1.0);
        let ray_bias = clamp(max(0.012, px_footprint * 1.5), 0.012, 0.25);
        let origin = wp + wn * ray_bias;
        let base_max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
        // UE 5.9.0 LumenReflections.cpp:56-108 (Reflections.RadianceCache):
        // Smoothly shorten rough glossy reflection rays (0.2 -> 50m down to 0.35 -> 10m)
        // ONLY when Radiance Cache has valid probe coverage at `wp` (never shortening smooth < 0.2).
        var rc_cutoff = vec2<f32>(base_max_dist, 0.0);
        if (!skip_denoise && roughness >= 0.2) {
          rc_cutoff = rc_compute_reflection_cutoff(wp, wn, roughness, u_lumen);
        }
        let use_rc_cutoff = rc_cutoff.y > 0.5;
        let max_dist = rc_cutoff.x;
        let ss_dist = min(max_dist, 64.0);
        var used_ss = false;
        var traced_rad = vec3<f32>(0.0);
        var hit_dist = max_dist;
        var cleared_dist = 0.015;
        // UE 5.9.0 LumenReflectionTracing.cpp:1228: run Screen-Space HZB Traces for both Opaque
        // (`has_mr`) and Single-Layer Water / Front-Layer (`allow_prev_sc`) before falling back to HWRT.
        let prev_sc_dims = vec2<i32>(textureDimensions(t_prev_sc, 0));
        let has_prev_sc = allow_prev_sc && (prev_sc_dims.x > 1 || prev_sc_dims.y > 1);
        let do_ss = has_mr || allow_prev_sc;
        let run_ss = do_ss && (has_mr || has_prev_sc);
        if (run_ss) {
          // UE 5.9.0 HZBTracing.ush:76 (HZB_TRACE_INCLUDE_FULL_RES_DEPTH = 1):
          // Opaque reflections refine down to full-res depth (mip -1) for crisp contact reflections;
          // SLW / Front-Layer secondary passes stay on opaque Closest-HZB mip 0 to avoid water self-hits.
          let use_full_res_hzb = has_mr && ((refl_flags_u & LUMEN_REFL_FLAG_USE_FULL_RES_HZB) != 0u);
          var ss: SsTraceResult;
          if (use_full_res_hzb) {
            ss = trace_screen_space_hzb_fullres(origin, rd, ss_dist, u_rnd.z, 40, 0.0, u_lumen, t_depth, t_hzb);
          } else {
            ss = trace_screen_space_hzb_ex(origin, rd, ss_dist, u_rnd.z, 40, 0.0, u_lumen, t_depth, t_hzb);
          }
          cleared_dist = ss.cleared_dist;
          if (ss.hit) {
            var ss_hit_n = vec3<f32>(0.0, 1.0, 0.0);
            var ss_hit_n_valid = true;
            if (has_mr) {
              let snp_ss = clamp(vec2<i32>(ss.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
              let raw_sn_ss = textureLoad(t_normal, snp_ss, 0).xyz;
              ss_hit_n = lumen_decode_normal(raw_sn_ss, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
              ss_hit_n_valid = dot(raw_sn_ss, raw_sn_ss) > 1e-4 && dot(ss_hit_n, -rd) > -0.10;
            }
            if (ss_hit_n_valid) {
              let hit_ndc_xy = vec2<f32>(ss.uv.x * 2.0 - 1.0, (1.0 - ss.uv.y) * 2.0 - 1.0);
              // UE 5.9.0 LumenReflectionTracing.usf:172: reproject SS hit with GBufferVelocityTexture
              // or true unjittered 3D prev_view_proj (matching TemporalAAHistory) so static grazing hits
              // have zero TAA jitter error and moving reflected objects do not smear.
              let hit_reproj = lumen_reproject_world_hit(ss.hit_pos, ss.uv, ss.hit_device_z, t_scene_velocity, u_lumen);
              let prev_huv = hit_reproj.prev_uv;
              let prev_hndc_xy = vec2<f32>(prev_huv.x * 2.0 - 1.0, (1.0 - prev_huv.y) * 2.0 - 1.0);
              let prev_reproj_ok = hit_reproj.valid;
              // UE 5.9.0 LumenReflectionTracing.usf:174-182: screen-edge vignette dithered into HWRT.
              let vignette = select(
                0.0,
                min(
                  lumen_compute_hit_vignette_from_screen_pos(hit_ndc_xy),
                  lumen_compute_hit_vignette_from_screen_pos(prev_hndc_xy),
                ),
                prev_reproj_ok,
              );
              let v_noise = lumen_ign(vec2<f32>(tp) + vec2<f32>(0.5), f32(frame_u & 7u));
              if (vignette >= v_noise) {
                let ss_hit_pos = ss.hit_pos;
                let hit_in_local_dirty =
                  u_lumen.local_dirty_sphere.w > 0.0 &&
                  length(ss_hit_pos - u_lumen.local_dirty_sphere.xyz) <= u_lumen.local_dirty_sphere.w;
                var hist_valid = false;
                if (
                  u_lumen.refl_params.w > 0.5 &&
                  u_lumen.pre_exposure.w < 0.5 &&
                  !hit_in_local_dirty &&
                  prev_huv.x >= 0.0 && prev_huv.x <= 1.0 &&
                  prev_huv.y >= 0.0 && prev_huv.y <= 1.0
                ) {
                  let g_dims_ss = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
                  let ghp_ss = clamp(vec2<i32>(prev_huv * vec2<f32>(g_dims_ss)), vec2<i32>(0), g_dims_ss - vec2<i32>(1));
                  let pg_ss = textureLoad(t_gi_geom_hist, ghp_ss, 0);
                  let prev_hit_pos = select(
                    ss_hit_pos,
                    lumen_reconstruct_prev_world_3d(ss.uv, prev_huv, ss_hit_pos, t_scene_velocity, t_gi_geom_hist, u_lumen),
                    hit_reproj.has_obj_vel,
                  );
                  let exp_d_ss = max(length(prev_hit_pos - u_lumen.prev_cam_pos.xyz), 0.1);
                  let hist_depth_tol = exp_d_ss * 0.04 * mix(0.5, 2.0, v_noise);
                  let hist_n = oct_decode(pg_ss.xy);
                  let normal_ok = select(dot(hist_n, -rd) > -0.10, dot(ss_hit_n, hist_n) >= 0.5, has_mr);
                  if (
                    pg_ss.z > 1e-3 &&
                    abs(pg_ss.z - exp_d_ss) < hist_depth_tol &&
                    normal_ok &&
                    lumen_unpack_gi_frames(pg_ss.w) >= 1.0
                  ) {
                    hist_valid = true;
                  }
                }
                if (has_prev_sc) {
                  // UE 5.9.0 LumenReflectionTracing.usf:188-209: accept Screen Trace hits ONLY when
                  // HistoryDepthTest passes (`hist_valid`); otherwise discard and rewind to `cleared_dist`
                  // (`LastVisibleHitUVz`) so HWRT traces the ray cleanly without unvalidated fallback noise.
                  if (hist_valid) {
                    let half_tex = vec2<f32>(0.5) / vec2<f32>(prev_sc_dims);
                    let clamped_huv = clamp(prev_huv, half_tex, vec2<f32>(1.0) - half_tex);
                    traced_rad = textureSampleLevel(t_prev_sc, s_lin, clamped_huv, 0.0).rgb * prev_pre_exp_corr;
                    hit_dist = ss.hit_dist;
                    used_ss = true;
                  }
                } else if (has_mr) {
                  let sc = textureSampleLevel(t_scene_color, s_lin, ss.uv, 0.0).rgb;
                  var hit_gi = vec3<f32>(0.0);
                  if (hist_valid) {
                    hit_gi = textureSampleLevel(t_gi_prev, s_lin, prev_huv, 0.0).rgb * prev_pre_exp_corr;
                  } else {
                    hit_gi = sample_rc_sh_stoch_fast(
                      ss_hit_pos,
                      ss_hit_n,
                      -rd,
                      min(ss.hit_dist * 0.45, 0.75),
                      u_rnd,
                    ).rgb * pre_exp;
                  }
                  let hit_albedo = textureSampleLevel(t_diffuse, s_lin, ss.uv, 0.0).rgb;
                  let hit_mrp = clamp(vec2<i32>(ss.uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
                  let hit_metallic = saturate(textureLoad(t_metal_rough, hit_mrp, 0).r);
                  traced_rad = sc + hit_albedo * (1.0 - hit_metallic) * hit_gi;
                  hit_dist = ss.hit_dist;
                  used_ss = true;
                }
              }
            }
          }
        }

        if (used_ss) {
          // UE 5.9.0 LumenReflectionTracing.usf:214-230: SceneColor / PrevSceneColor already
          // contains camera-to-hit height fog and aerial perspective; fog is applied only on HWRT hits.
          textureStore(out_refl_raw, tp, vec4<f32>(lumen_clamp_ray_intensity(traced_rad, 40.0), lumen_sanitize_f32(hit_dist, 0.0, 65000.0, max_dist)));
        } else {
          let tmin = select(0.015, clamp(cleared_dist - 0.12, 0.010, max(max_dist - 0.05, 0.010)), run_ss);
          let local_idx = atomicAdd(&wg_refl_local_cnt, 1u);
          // Sign bit of probe_info.w encodes bUseRadianceCache (UE RayTraceDistance bit 15).
          let packed_rough = bitcast<u32>(select(roughness, -roughness, use_rc_cutoff));
          wg_pending_ray[local_idx] = SpHwrtRay(
            vec4<f32>(origin, tmin),
            vec4<f32>(rd, max_dist),
            vec4<u32>(
              u32(tp.x),
              u32(tp.y),
              pack2x16unorm(saturate(u_rnd.xy)),
              packed_rough,
            ),
          );
        }
      }
    }
  }
  workgroupBarrier();

  let max_rays = arrayLength(&refl_hwrt_rays);
  let local_total = atomicLoad(&wg_refl_local_cnt);
  if (flat == 0u && local_total > 0u) {
    atomicStore(&refl_ctrl[2], max_rays);
    wg_refl_global_base = atomicAdd(&refl_ctrl[0], local_total);
  }
  workgroupBarrier();

  if (flat < local_total) {
    let dst = wg_refl_global_base + flat;
    if (dst < max_rays) {
      refl_hwrt_rays[dst] = wg_pending_ray[flat];
    } else {
      let ov_ray = wg_pending_ray[flat];
      let ov_tp = vec2<i32>(i32(ov_ray.probe_info.x), i32(ov_ray.probe_info.y));
      textureStore(out_refl_raw, ov_tp, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
      textureStore(out_refl_ray, ov_tp, vec4<f32>(0.0, 0.0, 0.0, -1.0));
    }
  }
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  refl_trace_core(vec2<i32>(wid.xy) * 8, lid.xy, t_scene_color, false);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main_secondary(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  refl_trace_core(vec2<i32>(wid.xy) * 8, lid.xy, t_prev_scene_color, true);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main_tiled(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  if (wid.x >= arrayLength(&s_refl_tiles)) {
    return;
  }
  let packed = s_refl_tiles[wid.x];
  let tile_xy = vec2<i32>(i32(packed & 0xffffu), i32(packed >> 16u));
  refl_trace_core(tile_xy * 8, lid.xy, t_prev_scene_color, true);
}
