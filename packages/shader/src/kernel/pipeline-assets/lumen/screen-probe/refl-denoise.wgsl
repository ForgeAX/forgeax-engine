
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
// Bound only by cs_main_tiled (pruned from cs_main auto-BGL).
@group(0) @binding(12) var<storage, read> s_refl_tiles: array<u32>;

const REFL_NEIGHBORHOOD_CLAMP_SCALE: f32 = 1.0;

// UE 5.9.0 LumenReflectionDenoiserTemporal.usf:68-70: compact packed uint2 12x12 tile (1152B vs 5760B).
var<workgroup> wg_ycc_packed: array<vec2<u32>, 144>;

fn pack_ycc_valid(v: vec4<f32>) -> vec2<u32> {
  return vec2<u32>(pack2x16float(v.xy), pack2x16float(v.zw));
}

fn unpack_ycc_valid(p: vec2<u32>) -> vec4<f32> {
  let lo = unpack2x16float(p.x);
  let hi = unpack2x16float(p.y);
  return vec4<f32>(lo.x, lo.y, hi.x, hi.y);
}

// UE 5.9.0 MonteCarlo.ush GetSpecularDominantDirFactor(Roughness)
fn get_specular_dominant_dir_factor(roughness: f32) -> f32 {
  let a = saturate(roughness);
  let smoothness = saturate(1.0 - a);
  return smoothness * (sqrt(smoothness) + a);
}

struct ReflHistorySample {
  hist: vec4<f32>,
  frames: f32,
  hit_d: f32,
  valid: bool,
};

fn refl_tap_valid_finite(v: vec4<f32>) -> bool {
  return (v.r >= 0.0) && all((v >= vec4<f32>(-1e30)) & (v <= vec4<f32>(1e30)));
}

fn refl_pre_exp_correct_tap(h_tap: vec4<f32>, prev_pre_exp_corr: f32, pre_exp_changed: bool) -> vec4<f32> {
  let h_rgb_clean = lumen_sanitize_rgb(h_tap.rgb);
  let h_rgb_corr = lumen_sanitize_rgb(h_rgb_clean * prev_pre_exp_corr);
  let h_ds_corr = refl_rgb_to_ds(h_rgb_corr);
  var h_m2_corr = lumen_sanitize_f32(h_tap.a, 0.0, 65000.0, 0.0);
  if (pre_exp_changed) {
    let old_l = max(lumen_luma(refl_rgb_to_ds(h_rgb_clean)), 1e-4);
    let new_l = lumen_luma(h_ds_corr);
    let ratio = new_l / old_l;
    h_m2_corr = lumen_sanitize_f32(h_m2_corr * (ratio * ratio), 0.0, 65000.0, 0.0);
  }
  return vec4<f32>(h_ds_corr, h_m2_corr);
}

fn refl_sample_roughness_normal(uv: vec2<f32>, has_mr: bool) -> vec4<f32> {
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n4 = textureLoad(t_normal, np, 0);
  var roughness = clamp(raw_n4.w, 0.04, 1.0);
  if (has_mr) {
    let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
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
    lumen_safe_normalize(raw_n4.xyz, vec3<f32>(0.0, 1.0, 0.0)),
    lumen_decode_normal(raw_n4.xyz, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view),
    has_mr,
  );
  return vec4<f32>(wn, roughness);
}

fn refl_reproject_surface(depth_uv: vec2<f32>, depth: f32, has_mr: bool) -> LumenReprojResult {
  if (has_mr) {
    return lumen_reproject_pixel(depth_uv, depth, t_scene_velocity, u_lumen);
  }
  let ndc_curr = vec4<f32>(depth_uv.x * 2.0 - 1.0, (1.0 - depth_uv.y) * 2.0 - 1.0, depth, 1.0);
  let prev_clip = u_lumen.clip_to_prev_clip * ndc_curr;
  if (prev_clip.w <= 1e-4) {
    return LumenReprojResult(vec2<f32>(-1.0), false, false);
  }
  let prev_ndc = prev_clip.xyz / prev_clip.w;
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  let in_b = prev_uv.x >= 0.0 && prev_uv.x <= 1.0 && prev_uv.y >= 0.0 && prev_uv.y <= 1.0;
  return LumenReprojResult(prev_uv, in_b, false);
}

// UE 5.9.0 LumenPosition.ush:65-87 & LumenReflectionDenoiserTemporal.usf:140-147,369-388:
// Reprojects the virtual reflection hit point (SceneDepth + ReflectionHitDistance) via unjittered
// ClipToPrevClip, adding the dynamic object velocity delta from t_scene_velocity.
fn lumen_reproject_reflection_hit(
  depth_uv: vec2<f32>,
  depth: f32,
  wp: vec3<f32>,
  view_out: vec3<f32>,
  hit_dist: f32,
  surf_reproj: LumenReprojResult,
) -> vec3<f32> {
  if (surf_reproj.has_obj_vel && !surf_reproj.valid) {
    return vec3<f32>(-1.0, -1.0, 0.0);
  }
  let virtual_wp = wp + view_out * hit_dist;
  let curr_hclip = u_lumen.view_proj * vec4<f32>(virtual_wp, 1.0);
  // TAA jitter only affects clip XY, so curr_hclip.z / curr_hclip.w is exact unjittered Reverse-Z DeviceZ.
  let hit_depth = select(0.0, clamp(curr_hclip.z / curr_hclip.w, 0.0, 1.0), curr_hclip.w > 1e-4);
  let ndc_xy = vec2<f32>(depth_uv.x * 2.0 - 1.0, (1.0 - depth_uv.y) * 2.0 - 1.0);
  let prev_hclip = u_lumen.clip_to_prev_clip * vec4<f32>(ndc_xy, hit_depth, 1.0);
  if (prev_hclip.w <= 1e-4) {
    return vec3<f32>(-1.0, -1.0, 0.0);
  }
  let prev_hndc = prev_hclip.xyz / prev_hclip.w;
  var prev_huv = vec2<f32>(prev_hndc.x * 0.5 + 0.5, 0.5 - prev_hndc.y * 0.5);
  if (surf_reproj.has_obj_vel) {
    let ref_prev_clip = u_lumen.clip_to_prev_clip * vec4<f32>(ndc_xy, depth, 1.0);
    if (ref_prev_clip.w > 1e-4) {
      let ref_prev_ndc = ref_prev_clip.xyz / ref_prev_clip.w;
      let ref_prev_uv = vec2<f32>(ref_prev_ndc.x * 0.5 + 0.5, 0.5 - ref_prev_ndc.y * 0.5);
      prev_huv += surf_reproj.prev_uv - ref_prev_uv;
    }
  }
  let in_b = prev_huv.x >= 0.0 && prev_huv.x <= 1.0 && prev_huv.y >= 0.0 && prev_huv.y <= 1.0;
  return vec3<f32>(prev_huv, select(0.0, 1.0, in_b));
}

fn fetch_surface_refl_history(
  reproj: LumenReprojResult,
  dims: vec2<i32>,
  geom_dims: vec2<i32>,
  wn: vec3<f32>,
  expected_prev_dist: f32,
  base_surf_thresh: f32,
  hit_dist: f32,
  has_mr: bool,
  prev_pre_exp_corr: f32,
  pre_exp_changed: bool,
) -> ReflHistorySample {
  if (!reproj.valid) {
    return ReflHistorySample(vec4<f32>(0.0), 0.0, hit_dist, false);
  }
  let surf_depth_thresh = select(base_surf_thresh, base_surf_thresh * 1.5, reproj.has_obj_vel);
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
      if (!refl_tap_valid_finite(h_tap)) {
        continue;
      }
      let hp_uv = (vec2<f32>(hp) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
      let g_hp = clamp(vec2<i32>(hp_uv * vec2<f32>(geom_dims)), vec2<i32>(0), geom_dims - vec2<i32>(1));
      let pg = textureLoad(t_gi_geom_hist, g_hp, 0);
      let meta_tap = textureLoad(t_meta_hist, hp, 0);
      let prev_dist = lumen_sanitize_f32(select(meta_tap.z, pg.z, has_mr), 0.0, 1e7, 0.0);
      if (prev_dist <= 1e-3) {
        continue;
      }
      let prev_n = select(
        lumen_safe_normalize(pg.xyz, vec3<f32>(0.0, 1.0, 0.0)),
        oct_decode(pg.xy),
        has_mr,
      );
      if (abs(prev_dist - expected_prev_dist) >= surf_depth_thresh || dot(wn, prev_n) < 0.7071) {
        continue;
      }
      let h_corr = refl_pre_exp_correct_tap(h_tap, prev_pre_exp_corr, pre_exp_changed);
      h_sum += h_corr * bw;
      f_sum += lumen_sanitize_f32(meta_tap.x, 0.0, 64.0, 0.0) * bw;
      hd_sum += lumen_sanitize_f32(meta_tap.y, 0.0, 65000.0, hit_dist) * bw;
      hw_sum += bw;
    }
  }
  if (hw_sum <= 1e-4) {
    return ReflHistorySample(vec4<f32>(0.0), 0.0, hit_dist, false);
  }
  return ReflHistorySample(h_sum / hw_sum, f_sum / hw_sum, hd_sum / hw_sum, true);
}

// UE 5.9.0 LumenReflectionDenoiserTemporal.usf:185-210 (REFLECT_HIT_DEPTH_TEST 0):
// Virtual hit-reprojected history skips surface-normal/depth rejection and validates lighting only.
fn fetch_hit_refl_history(
  prev_huv: vec2<f32>,
  dims: vec2<i32>,
  hit_dist: f32,
  prev_pre_exp_corr: f32,
  pre_exp_changed: bool,
) -> ReflHistorySample {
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
      if (!refl_tap_valid_finite(h_tap)) {
        continue;
      }
      let m_tap = lumen_sanitize_f32(textureLoad(t_meta_hist, hp, 0).x, 0.0, 64.0, 0.0);
      let h_corr = refl_pre_exp_correct_tap(h_tap, prev_pre_exp_corr, pre_exp_changed);
      h_sum += h_corr * bw;
      f_sum += m_tap * bw;
      hw_sum += bw;
    }
  }
  if (hw_sum <= 1e-4) {
    return ReflHistorySample(vec4<f32>(0.0), 0.0, hit_dist, false);
  }
  return ReflHistorySample(h_sum / hw_sum, f_sum / hw_sum, hit_dist, true);
}

fn refl_compute_neighborhood_moments(lid: vec2<u32>, curr_ycc: vec3<f32>) -> array<vec3<f32>, 2> {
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
  return array<vec3<f32>, 2>(mean_ycc, std_ycc);
}

fn refl_denoise_tile(tile_coord: vec2<i32>, lid: vec2<u32>) {
  let dims = vec2<i32>(textureDimensions(out_refl_hist));
  let tile_origin = tile_coord * 8 - vec2<i32>(2);
  let flat_lid = lid.y * 8u + lid.x;

  // Cooperative 12x12 groupshared preload (skip corners as in UE 5.9.0 DenoiserTemporal.usf:309).
  for (var idx = flat_lid; idx < 144u; idx = idx + 64u) {
    let lx = i32(idx % 12u);
    let ly = i32(idx / 12u);
    let is_corner = (lx == 0 || lx == 11) && (ly == 0 || ly == 11);
    var packed_val = vec4<f32>(0.0);
    if (!is_corner) {
      let sp = tile_origin + vec2<i32>(lx, ly);
      if (sp.x >= 0 && sp.y >= 0 && sp.x < dims.x && sp.y < dims.y) {
        let tap = textureLoad(t_curr, sp, 0);
        if (refl_tap_valid_finite(tap)) {
          let ycc = refl_rgb_to_ycocg(refl_rgb_to_ds(lumen_sanitize_rgb(tap.rgb)));
          packed_val = vec4<f32>(ycc, 1.0);
        }
      }
    }
    wg_ycc_packed[idx] = pack_ycc_valid(packed_val);
  }
  workgroupBarrier();

  let p = tile_coord * 8 + vec2<i32>(lid);
  if (p.x < 0 || p.y < 0 || p.x >= dims.x || p.y >= dims.y) {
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
  if (!refl_tap_valid_finite(center_raw)) {
    textureStore(out_refl_hist, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    textureStore(out_refl_meta, p, vec4<f32>(0.0));
    return;
  }
  let curr_ds = lumen_sanitize_rgb(refl_ycocg_to_rgb(center_ycc_w.xyz));
  let curr_rgb = lumen_sanitize_rgb(center_raw.rgb);
  let curr_ds_luma = lumen_luma(curr_ds);
  let curr_m2 = lumen_sanitize_f32(curr_ds_luma * curr_ds_luma, 0.0, 65000.0, 0.0);
  // Support full hit distances including FarField & Sky (bounded to FP16 finite range).
  let hit_dist = clamp(center_raw.a, 0.0, 65000.0);

  let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_refl_hist, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    textureStore(out_refl_meta, p, vec4<f32>(0.0));
    return;
  }

  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
  let view_vec = wp - u_lumen.cam_pos_maxdist.xyz;
  let cam_dist = max(length(view_vec), 0.1);
  let view_out = view_vec / cam_dist;

  let skip_denoise = (u32(max(u_lumen.refl_extra.w, 0.0) + 0.5) & 4u) != 0u;
  if (skip_denoise || u_lumen.refl_params.w < 0.5 || u_lumen.refl_params.z < 1.5 || u_lumen.pre_exposure.w >= 0.99) {
    textureStore(out_refl_hist, p, vec4<f32>(curr_rgb, curr_m2));
    textureStore(out_refl_meta, p, vec4<f32>(0.0, hit_dist, cam_dist, 1.0));
    return;
  }

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let has_mr = mr_dims.x > 1 || mr_dims.y > 1;
  let wn_rough = refl_sample_roughness_normal(uv, has_mr);
  let wn = wn_rough.xyz;
  let roughness = wn_rough.w;

  let moments = refl_compute_neighborhood_moments(lid.xy, center_ycc_w.xyz);
  let mean_ycc = moments[0];
  let std_ycc = moments[1];
  let frame_u = u32(u_lumen.screen_frame.z);
  let downsample_factor = select(u32(u_lumen.refl_extra.x + 0.5), 2u, u_lumen.refl_extra.x < 0.5);
  let jit_off = refl_tile_jitter(p / 2, frame_u);
  let b_reconstructed = (downsample_factor > 1u) && (((p.x & 1) != jit_off.x) || ((p.y & 1) != jit_off.y));
  let extent = std_ycc * REFL_NEIGHBORHOOD_CLAMP_SCALE * select(1.0, 2.0, b_reconstructed) + vec3<f32>(0.01);

  let ndv = saturate(dot(wn, -view_out));
  // Fetch 1: Surface-reprojected history via SceneVelocity + unjittered ClipToPrevClip,
  // using 3D velocity world-position reconstruction for moving-object depth rejection.
  let reproj = refl_reproject_surface(depth_uv, depth, has_mr);
  let prev_wp = select(
    wp,
    lumen_reconstruct_prev_world_3d(depth_uv, reproj.prev_uv, wp, t_scene_velocity, t_gi_geom_hist, u_lumen),
    reproj.valid && reproj.has_obj_vel && has_mr,
  );
  let expected_prev_dist = max(length(prev_wp - u_lumen.prev_cam_pos.xyz), 0.1);
  let dither = lumen_ign(vec2<f32>(p), u_lumen.screen_frame.z);
  let base_surf_thresh = expected_prev_dist * 0.03 * mix(0.5, 1.5, dither) / clamp(ndv, 0.1, 1.0);
  let geom_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
  let prev_pre_exp_corr = lumen_prev_pre_exp_corr(u_lumen);
  let pre_exp_changed = abs(prev_pre_exp_corr - 1.0) > 1e-4;

  let surf = fetch_surface_refl_history(
    reproj, dims, geom_dims, wn, expected_prev_dist, base_surf_thresh, hit_dist, has_mr, prev_pre_exp_corr, pre_exp_changed,
  );

  // Fetch 2: Virtual hit-distance parallax-reprojected history (unjittered ClipToPrevClip + dynamic velocity delta).
  var hit_sample = ReflHistorySample(vec4<f32>(0.0), 0.0, hit_dist, false);
  if (get_specular_dominant_dir_factor(roughness) > 0.5 && hit_dist > 0.05) {
    let hit_reproj = lumen_reproject_reflection_hit(depth_uv, depth, wp, view_out, hit_dist, reproj);
    if (hit_reproj.z > 0.5) {
      hit_sample = fetch_hit_refl_history(hit_reproj.xy, dims, hit_dist, prev_pre_exp_corr, pre_exp_changed);
    }
  }

  if (!surf.valid && !hit_sample.valid) {
    textureStore(out_refl_hist, p, vec4<f32>(curr_rgb, curr_m2));
    textureStore(out_refl_meta, p, vec4<f32>(0.0, hit_dist, cam_dist, 1.0));
    return;
  }

  // UE 5.9.0 DenoiserTemporal.usf:492-515: clamp Hit and Surface histories SEPARATELY before mixing.
  let surf_ycc = refl_rgb_to_ycocg(lumen_sanitize_rgb(surf.hist.rgb));
  let hit_ycc = refl_rgb_to_ycocg(lumen_sanitize_rgb(hit_sample.hist.rgb));
  let surf_ycc_clamped = clamp(surf_ycc, mean_ycc - extent, mean_ycc + extent);
  let hit_ycc_clamped = clamp(hit_ycc, mean_ycc - extent, mean_ycc + extent);

  var surf_alpha = 0.0;
  if (hit_sample.valid && surf.valid) {
    let hit_err = length(mean_ycc - hit_ycc);
    let surf_err = length(mean_ycc - surf_ycc);
    if (hit_err > surf_err + 0.01) {
      surf_alpha = 0.8;
    }
  }
  surf_alpha = select(1.0, surf_alpha, hit_sample.valid);

  let hist_ycc_unclamped = select(
    select(mix(hit_ycc, surf_ycc, surf_alpha), surf_ycc, surf_alpha >= 0.9999),
    hit_ycc,
    surf_alpha <= 1e-6,
  );
  let hist_ycc_clamped = select(
    select(mix(hit_ycc_clamped, surf_ycc_clamped, surf_alpha), surf_ycc_clamped, surf_alpha >= 0.9999),
    hit_ycc_clamped,
    surf_alpha <= 1e-6,
  );
  let safe_hit_m2 = lumen_sanitize_f32(hit_sample.hist.a, 0.0, 65000.0, curr_m2);
  let safe_surf_m2 = lumen_sanitize_f32(surf.hist.a, 0.0, 65000.0, curr_m2);
  let hist_m2 = select(
    select(mix(safe_hit_m2, safe_surf_m2, surf_alpha), safe_surf_m2, surf_alpha >= 0.9999),
    safe_hit_m2,
    surf_alpha <= 1e-6,
  );
  let hist_frames = select(hit_sample.frames, surf.frames, surf_alpha > 0.5);

  let norm_dist = length(abs(hist_ycc_clamped - hist_ycc_unclamped) / max(extent, vec3<f32>(0.1)));
  let confidence = 0.75 * saturate(1.0 - norm_dist) + 0.25;
  // UE 5.9.0 LumenReflectionDenoiserTemporal.usf:415-419: gate fast mirror accumulation strictly on 1x1 full-res tracing.
  let max_frames = select(12.0, mix(2.0, 12.0, saturate(roughness / 0.05)), downsample_factor == 1u);
  let num_frames = min(hist_frames * confidence + 1.0, max_frames);
  let alpha = clamp(1.0 / (num_frames + select(0.0, 4.0, b_reconstructed)), 0.0, 1.0);
  let hist_ds = lumen_sanitize_rgb(refl_ycocg_to_rgb(hist_ycc_clamped));
  let out_ds = select(mix(hist_ds, curr_ds, alpha), curr_ds, alpha >= 0.9999);
  let out_rgb = lumen_sanitize_rgb(refl_ds_to_rgb(out_ds));
  let out_m2 = lumen_sanitize_f32(select(mix(hist_m2, curr_m2, alpha), curr_m2, alpha >= 0.9999), 0.0, 65000.0, curr_m2);
  let safe_surf_hd = lumen_sanitize_f32(surf.hit_d, 0.0, 65000.0, hit_dist);
  let out_hit_d = select(hit_dist, select(mix(safe_surf_hd, hit_dist, alpha), hit_dist, alpha >= 0.9999), surf.valid);

  textureStore(out_refl_hist, p, vec4<f32>(out_rgb, out_m2));
  textureStore(out_refl_meta, p, vec4<f32>(num_frames, out_hit_d, cam_dist, 1.0));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  refl_denoise_tile(vec2<i32>(wid.xy), lid.xy);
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
  refl_denoise_tile(tile_xy, lid.xy);
}
