
__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_curr: texture_2d<f32>;
@group(0) @binding(2) var t_hist: texture_2d<f32>;
@group(0) @binding(3) var t_meta_hist: texture_2d<f32>;
@group(0) @binding(4) var t_depth: texture_depth_2d;
@group(0) @binding(5) var t_normal: texture_2d<f32>;
@group(0) @binding(6) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(7) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(8) var out_refl_hist: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var out_refl_meta: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var t_scene_velocity: texture_2d<u32>;
@group(0) @binding(11) var t_shading_aux: texture_2d<f32>;

const REFL_NEIGHBORHOOD_CLAMP_SCALE: f32 = 1.0;

// UE 5.8.1 LumenReflectionDenoiserTemporal.usf:68-70: compact packed uint2 12x12 tile (1152B vs 5760B).
var<workgroup> wg_ycc_packed: array<vec2<u32>, 144>;

fn pack_ycc_valid(v: vec4<f32>) -> vec2<u32> {
  return vec2<u32>(pack2x16float(v.xy), pack2x16float(v.zw));
}

fn unpack_ycc_valid(p: vec2<u32>) -> vec4<f32> {
  let lo = unpack2x16float(p.x);
  let hi = unpack2x16float(p.y);
  return vec4<f32>(lo.x, lo.y, hi.x, hi.y);
}

// UE 5.8.1 MonteCarlo.ush GetSpecularDominantDirFactor(Roughness)
fn get_specular_dominant_dir_factor(roughness: f32) -> f32 {
  let a = saturate(roughness);
  let smoothness = saturate(1.0 - a);
  return smoothness * (sqrt(smoothness) + a);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let dims = vec2<i32>(textureDimensions(out_refl_hist));
  let tile_origin = vec2<i32>(wid.xy) * 8 - vec2<i32>(2);
  let flat_lid = lid.y * 8u + lid.x;

  // Cooperative 12x12 groupshared preload (skip corners as in UE 5.8.1 DenoiserTemporal.usf:309).
  for (var idx = flat_lid; idx < 144u; idx = idx + 64u) {
    let lx = i32(idx % 12u);
    let ly = i32(idx / 12u);
    let is_corner = (lx == 0 || lx == 11) && (ly == 0 || ly == 11);
    var packed_val = vec4<f32>(0.0);
    if (!is_corner) {
      let sp = tile_origin + vec2<i32>(lx, ly);
      if (sp.x >= 0 && sp.y >= 0 && sp.x < dims.x && sp.y < dims.y) {
        let tap = textureLoad(t_curr, sp, 0);
        if (tap.r >= 0.0) {
          let ycc = refl_rgb_to_ycocg(refl_rgb_to_ds(tap.rgb));
          packed_val = vec4<f32>(ycc, 1.0);
        }
      }
    }
    wg_ycc_packed[idx] = pack_ycc_valid(packed_val);
  }
  workgroupBarrier();

  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }

  let center_idx = (lid.y + 2u) * 12u + (lid.x + 2u);
  let center_ycc_w = unpack_ycc_valid(wg_ycc_packed[center_idx]);
  if (center_ycc_w.w < 0.5) {
    textureStore(out_refl_hist, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    textureStore(out_refl_meta, p, vec4<f32>(0.0));
    return;
  }

  let center_raw = textureLoad(t_curr, p, 0);
  let curr_ds = refl_ycocg_to_rgb(center_ycc_w.xyz);
  let curr_rgb = max(center_raw.rgb, vec3<f32>(0.0));
  let curr_ds_luma = lumen_luma(curr_ds);
  let curr_m2 = curr_ds_luma * curr_ds_luma;
  let hit_dist = clamp(center_raw.a, 0.0, 48.0);

  if (u_lumen.refl_params.w < 0.5 || u_lumen.refl_params.z < 1.5 || u_lumen.pre_exposure.w >= 0.99) {
    textureStore(out_refl_hist, p, vec4<f32>(curr_rgb, curr_m2));
    textureStore(out_refl_meta, p, vec4<f32>(0.0, hit_dist, 0.0, 1.0));
    return;
  }

  let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_refl_hist, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    textureStore(out_refl_meta, p, vec4<f32>(0.0));
    return;
  }

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let has_mr = mr_dims.x > 1 || mr_dims.y > 1;
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n4 = textureLoad(t_normal, np, 0);
  var roughness = clamp(raw_n4.w, 0.04, 1.0);
  if (has_mr) {
    let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
    roughness = clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0);
    if (u32(max(raw_n4.w, 0.0) + 0.5) == 4u) {
      let aux_dims = vec2<i32>(textureDimensions(t_shading_aux, 0));
      if (aux_dims.x > 1 || aux_dims.y > 1) {
        let aux_p = clamp(vec2<i32>(uv * vec2<f32>(aux_dims)), vec2<i32>(0), aux_dims - vec2<i32>(1));
        let aux = textureLoad(t_shading_aux, aux_p, 0);
        if (aux.x > 0.001) {
          roughness = clamp(aux.y, 0.04, 1.0);
        }
      }
    }
  }
  let wn = select(
    normalize(select(vec3<f32>(0.0, 1.0, 0.0), raw_n4.xyz, dot(raw_n4.xyz, raw_n4.xyz) > 1e-4)),
    lumen_decode_normal(raw_n4.xyz, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view),
    has_mr,
  );
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
  let view_vec = wp - u_lumen.cam_pos_maxdist.xyz;
  let cam_dist = max(length(view_vec), 0.1);
  let view_out = view_vec / cam_dist;

  // UE 5.8.1 GetNeighborhood (21-tap 5x5 minus corners in packed YCoCg groupshared memory).
  let curr_ycc = center_ycc_w.xyz;
  var m1 = curr_ycc;
  var m2 = curr_ycc * curr_ycc;
  var nw_sum = 1.0;
  let cx = i32(lid.x) + 2;
  let cy = i32(lid.y) + 2;
  for (var dy = -2; dy <= 2; dy = dy + 1) {
    for (var dx = -2; dx <= 2; dx = dx + 1) {
      if ((dx == 0 && dy == 0) || (abs(dx) == 2 && abs(dy) == 2)) {
        continue;
      }
      let s_idx = u32((cy + dy) * 12 + (cx + dx));
      let tap = unpack_ycc_valid(wg_ycc_packed[s_idx]);
      m1 += tap.xyz;
      m2 += tap.xyz * tap.xyz;
      nw_sum += tap.w;
    }
  }
  let mean_ycc = m1 / max(nw_sum, 1.0);
  let std_ycc = sqrt(max(m2 / max(nw_sum, 1.0) - mean_ycc * mean_ycc, vec3<f32>(0.0)));
  let frame_u = u32(u_lumen.screen_frame.z);
  let jit_off = refl_tile_jitter(p / 2, frame_u);
  let b_reconstructed = ((p.x & 1) != jit_off.x) || ((p.y & 1) != jit_off.y);
  let extent = std_ycc * REFL_NEIGHBORHOOD_CLAMP_SCALE * select(1.0, 2.0, b_reconstructed) + vec3<f32>(0.01);

  // Fetch 1: Surface-reprojected history via SceneVelocity + ClipToPrevClip.
  let ndv = saturate(dot(wn, -view_out));
  let expected_prev_dist = max(length(wp - u_lumen.prev_cam_pos.xyz), 0.1);
  let dither = lumen_ign(vec2<f32>(p), u_lumen.screen_frame.z);
  let base_surf_thresh = expected_prev_dist * 0.03 * mix(0.5, 1.5, dither) / clamp(ndv, 0.1, 1.0);
  let geom_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));

  let prev_pre_exp_corr = lumen_prev_pre_exp_corr(u_lumen);
  let pre_exp_changed = abs(prev_pre_exp_corr - 1.0) > 1e-4;
  var surf_valid = false;
  var surf_hist = vec4<f32>(0.0);
  var surf_frames = 0.0;
  var surf_hit_d = hit_dist;
  var reproj = LumenReprojResult(vec2<f32>(-1.0), false, false);
  if (has_mr) {
    reproj = lumen_reproject_pixel(depth_uv, depth, t_scene_velocity, u_lumen);
  } else {
    let ndc_curr = vec4<f32>(depth_uv.x * 2.0 - 1.0, (1.0 - depth_uv.y) * 2.0 - 1.0, depth, 1.0);
    let prev_clip = u_lumen.clip_to_prev_clip * ndc_curr;
    if (prev_clip.w > 1e-4) {
      let prev_ndc = prev_clip.xyz / prev_clip.w;
      let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
      let in_b = prev_uv.x >= 0.0 && prev_uv.x <= 1.0 && prev_uv.y >= 0.0 && prev_uv.y <= 1.0;
      reproj = LumenReprojResult(prev_uv, in_b, false);
    }
  }
  if (reproj.valid) {
    let surf_depth_thresh = select(base_surf_thresh, base_surf_thresh * 3.0, reproj.has_obj_vel);
    let hf = reproj.prev_uv * vec2<f32>(dims) - vec2<f32>(0.5);
    let hbase = vec2<i32>(floor(hf));
    let hfrac = saturate(fract(hf));
    var h_sum = vec4<f32>(0.0);
    var f_sum = 0.0;
    var hd_sum = 0.0;
    var hw_sum = 0.0;
    for (var hy = 0; hy <= 1; hy = hy + 1) {
      let wy = select(1.0 - hfrac.y, hfrac.y, hy == 1);
      for (var hx = 0; hx <= 1; hx = hx + 1) {
        let wx = select(1.0 - hfrac.x, hfrac.x, hx == 1);
        let bw = wx * wy;
        if (bw <= 0.01) {
          continue;
        }
        let hp = clamp(hbase + vec2<i32>(hx, hy), vec2<i32>(0), dims - vec2<i32>(1));
        let h_tap = textureLoad(t_hist, hp, 0);
        if (h_tap.r < 0.0) {
          continue;
        }
        let hp_uv = (vec2<f32>(hp) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
        let g_hp = clamp(vec2<i32>(hp_uv * vec2<f32>(geom_dims)), vec2<i32>(0), geom_dims - vec2<i32>(1));
        let pg = textureLoad(t_gi_geom_hist, g_hp, 0);
        let meta_tap = textureLoad(t_meta_hist, hp, 0);
        let prev_dist = select(meta_tap.z, pg.z, has_mr);
        if (prev_dist <= 1e-3) {
          continue;
        }
        let prev_n = select(
          normalize(select(vec3<f32>(0.0, 1.0, 0.0), pg.xyz, dot(pg.xyz, pg.xyz) > 1e-4)),
          oct_decode(pg.xy),
          has_mr,
        );
        if (abs(prev_dist - expected_prev_dist) >= surf_depth_thresh || dot(wn, prev_n) < 0.7071) {
          continue;
        }
        let h_rgb_corr = min(max(h_tap.rgb, vec3<f32>(0.0)) * prev_pre_exp_corr, vec3<f32>(65000.0));
        let h_ds_corr = refl_rgb_to_ds(h_rgb_corr);
        var h_m2_corr = h_tap.a;
        if (pre_exp_changed) {
          let old_l = max(lumen_luma(refl_rgb_to_ds(max(h_tap.rgb, vec3<f32>(0.0)))), 1e-4);
          let new_l = lumen_luma(h_ds_corr);
          let ratio = new_l / old_l;
          h_m2_corr = h_tap.a * (ratio * ratio);
        }
        h_sum += vec4<f32>(h_ds_corr, h_m2_corr) * bw;
        f_sum += meta_tap.x * bw;
        hd_sum += meta_tap.y * bw;
        hw_sum += bw;
      }
    }
    if (hw_sum > 1e-4) {
      surf_hist = h_sum / hw_sum;
      surf_frames = f_sum / hw_sum;
      surf_hit_d = hd_sum / hw_sum;
      surf_valid = true;
    }
  }

  // Fetch 2: Hit-reprojected history decoupled via GetSpecularDominantDirFactor(Roughness) > 0.5.
  var hit_valid = false;
  var hit_hist = vec4<f32>(0.0);
  var hit_frames = 0.0;
  if (get_specular_dominant_dir_factor(roughness) > 0.5 && hit_dist > 0.05) {
    let virtual_wp = wp + view_out * hit_dist;
    let prev_hclip = u_lumen.prev_view_proj * vec4<f32>(virtual_wp, 1.0);
    if (prev_hclip.w > 1e-4) {
      let prev_hndc = prev_hclip.xyz / prev_hclip.w;
      let prev_huv = vec2<f32>(prev_hndc.x * 0.5 + 0.5, 0.5 - prev_hndc.y * 0.5);
      if (prev_huv.x >= 0.0 && prev_huv.x <= 1.0 && prev_huv.y >= 0.0 && prev_huv.y <= 1.0) {
        let hf = prev_huv * vec2<f32>(dims) - vec2<f32>(0.5);
        let hbase = vec2<i32>(floor(hf));
        let hfrac = saturate(fract(hf));
        var h_sum = vec4<f32>(0.0);
        var f_sum = 0.0;
        var hw_sum = 0.0;
        for (var hy = 0; hy <= 1; hy = hy + 1) {
          let wy = select(1.0 - hfrac.y, hfrac.y, hy == 1);
          for (var hx = 0; hx <= 1; hx = hx + 1) {
            let wx = select(1.0 - hfrac.x, hfrac.x, hx == 1);
            let bw = wx * wy;
            if (bw <= 0.01) {
              continue;
            }
            let hp = clamp(hbase + vec2<i32>(hx, hy), vec2<i32>(0), dims - vec2<i32>(1));
            let h_tap = textureLoad(t_hist, hp, 0);
            if (h_tap.r < 0.0) {
              continue;
            }
            let m_tap = textureLoad(t_meta_hist, hp, 0).x;
            if (m_tap <= 0.01) {
              continue;
            }
            let hp_uv = (vec2<f32>(hp) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
            let g_hp = clamp(vec2<i32>(hp_uv * vec2<f32>(geom_dims)), vec2<i32>(0), geom_dims - vec2<i32>(1));
            let pg = textureLoad(t_gi_geom_hist, g_hp, 0);
            let h_prev_dist = select(textureLoad(t_meta_hist, hp, 0).z, pg.z, has_mr);
            let h_prev_n = select(
              normalize(select(vec3<f32>(0.0, 1.0, 0.0), pg.xyz, dot(pg.xyz, pg.xyz) > 1e-4)),
              oct_decode(pg.xy),
              has_mr,
            );
            if (h_prev_dist <= 1e-3 || dot(wn, h_prev_n) < 0.7071) {
              continue;
            }
            let h_rgb_corr = min(max(h_tap.rgb, vec3<f32>(0.0)) * prev_pre_exp_corr, vec3<f32>(65000.0));
            let h_ds_corr = refl_rgb_to_ds(h_rgb_corr);
            var h_m2_corr = h_tap.a;
            if (pre_exp_changed) {
              let old_l = max(lumen_luma(refl_rgb_to_ds(max(h_tap.rgb, vec3<f32>(0.0)))), 1e-4);
              let new_l = lumen_luma(h_ds_corr);
              let ratio = new_l / old_l;
              h_m2_corr = h_tap.a * (ratio * ratio);
            }
            h_sum += vec4<f32>(h_ds_corr, h_m2_corr) * bw;
            f_sum += m_tap * bw;
            hw_sum += bw;
          }
        }
        if (hw_sum > 1e-4) {
          hit_hist = h_sum / hw_sum;
          hit_frames = f_sum / hw_sum;
          hit_valid = true;
        }
      }
    }
  }

  if (!surf_valid && !hit_valid) {
    textureStore(out_refl_hist, p, vec4<f32>(curr_rgb, curr_m2));
    textureStore(out_refl_meta, p, vec4<f32>(0.0, hit_dist, cam_dist, 1.0));
    return;
  }

  // UE 5.8.1 DenoiserTemporal.usf:492-515: clamp Hit and Surface histories SEPARATELY before mixing.
  let surf_ycc = refl_rgb_to_ycocg(surf_hist.rgb);
  let hit_ycc = refl_rgb_to_ycocg(hit_hist.rgb);
  let surf_ycc_clamped = clamp(surf_ycc, mean_ycc - extent, mean_ycc + extent);
  let hit_ycc_clamped = clamp(hit_ycc, mean_ycc - extent, mean_ycc + extent);

  var surf_alpha = 0.0;
  if (hit_valid && surf_valid) {
    let hit_err = length(mean_ycc - hit_ycc);
    let surf_err = length(mean_ycc - surf_ycc);
    if (hit_err > surf_err + 0.01) {
      surf_alpha = 0.8;
    }
  }
  surf_alpha = select(1.0, surf_alpha, hit_valid);

  let hist_ycc_unclamped = mix(hit_ycc, surf_ycc, surf_alpha);
  let hist_ycc_clamped = mix(hit_ycc_clamped, surf_ycc_clamped, surf_alpha);
  let hist_m2 = mix(hit_hist.a, surf_hist.a, surf_alpha);
  let hist_frames = select(hit_frames, surf_frames, surf_alpha > 0.5);

  let norm_dist = length(abs(hist_ycc_clamped - hist_ycc_unclamped) / max(extent, vec3<f32>(0.1)));
  let confidence = 0.75 * saturate(1.0 - norm_dist) + 0.25;
  let max_frames = mix(2.0, 12.0, saturate(roughness / 0.05));
  let num_frames = min(hist_frames * confidence + 1.0, max_frames);
  let alpha = 1.0 / (num_frames + select(0.0, 4.0, b_reconstructed));
  let out_ds = mix(refl_ycocg_to_rgb(hist_ycc_clamped), curr_ds, alpha);
  let out_rgb = refl_ds_to_rgb(out_ds);
  let out_m2 = mix(hist_m2, curr_m2, alpha);
  let out_hit_d = select(hit_dist, mix(surf_hit_d, hit_dist, alpha), surf_valid);

  textureStore(out_refl_hist, p, vec4<f32>(out_rgb, out_m2));
  textureStore(out_refl_meta, p, vec4<f32>(num_frames, out_hit_d, cam_dist, 1.0));
}
