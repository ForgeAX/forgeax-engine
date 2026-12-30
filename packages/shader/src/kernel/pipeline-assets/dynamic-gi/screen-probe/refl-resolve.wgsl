
@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var t_refl_raw: texture_2d<f32>;
@group(0) @binding(2) var t_refl_ray: texture_2d<f32>;
@group(0) @binding(3) var t_depth: texture_depth_2d;
@group(0) @binding(4) var t_normal: texture_2d<f32>;
@group(0) @binding(5) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(6) var out_refl_resolved: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var t_shading_aux: texture_2d<f32>;
// Bound only by cs_main_tiled (pruned from cs_main auto-BGL).
@group(0) @binding(8) var<storage, read> s_refl_tiles: array<u32>;

//supports both 1x1 full-res (direct center + mirror skip)
// and 2x2 half-res (4-rooks 2x2 tent upsample) + 5-tap D_GGX / RayPDF spatial reuse.
fn refl_concentric_disk(u: vec2<f32>) -> vec2<f32> {
  let s = u * 2.0 - vec2<f32>(1.0);
  if (abs(s.x) < 1e-6 && abs(s.y) < 1e-6) {
    return vec2<f32>(0.0);
  }
  var r = 0.0;
  var theta = 0.0;
  if (abs(s.x) > abs(s.y)) {
    r = s.x;
    theta = (PI * 0.25) * (s.y / s.x);
  } else {
    r = s.y;
    theta = (PI * 0.5) - (PI * 0.25) * (s.x / s.y);
  }
  return vec2<f32>(r * cos(theta), r * sin(theta));
}

fn refl_resolve_pixel(p: vec2<i32>) {
  let dims = vec2<i32>(textureDimensions(out_refl_resolved));
  if (p.x < 0 || p.y < 0 || p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  if (u_dynamic_gi.refl_params.z < 0.5 || u_dynamic_gi.gi_params.z < 0.5) {
    textureStore(out_refl_resolved, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    return;
  }

  let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_refl_resolved, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    return;
  }

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let has_mr = mr_dims.x > 1 || mr_dims.y > 1;
  let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n4 = textureLoad(t_normal, np, 0);
  let raw_n = raw_n4.xyz;
  var roughness = select(
    clamp(raw_n4.w, 0.04, 1.0),
    clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0),
    has_mr,
  );
  let shading_model = u32(max(raw_n4.w, 0.0) + 0.5);
  let is_foliage = has_mr && (shading_model == DYNAMIC_GI_SM_TWO_SIDED_FOLIAGE);
  if (has_mr && shading_model == DYNAMIC_GI_SM_CLEAR_COAT) {
    let aux_dims = vec2<i32>(textureDimensions(t_shading_aux, 0));
    if (aux_dims.x > 1 || aux_dims.y > 1) {
      let aux_p = clamp(vec2<i32>(uv * vec2<f32>(aux_dims)), vec2<i32>(0), aux_dims - vec2<i32>(1));
      let aux = textureLoad(t_shading_aux, aux_p, 0);
      if (aux.x > 0.001) {
        roughness = clamp(aux.y, 0.04, 1.0);
      }
    }
  }
  let base_max_rough = max(u_dynamic_gi.refl_params.y, 0.08);
  let refl_max_rough_foliage = select(
    min(base_max_rough, max(u_dynamic_gi.refl_extra.z, 0.0)),
    base_max_rough,
    u_dynamic_gi.refl_extra.x < 0.5 && u_dynamic_gi.refl_extra.z <= 0.0,
  );
  let max_rough = select(base_max_rough, refl_max_rough_foliage, is_foliage);
  if (roughness >= max_rough || dot(raw_n, raw_n) < 1e-4) {
    textureStore(out_refl_resolved, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
    return;
  }
  let wn = select(
    dynamic_gi_safe_normalize(raw_n, vec3<f32>(0.0, 1.0, 0.0)),
    dynamic_gi_decode_normal(raw_n, u32(u_dynamic_gi.screen_frame.w + 0.5), u_dynamic_gi.inv_view),
    has_mr,
  );
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = dynamic_gi_reconstruct_world(depth_uv, depth, u_dynamic_gi.inv_view_proj);
  let cam_dist = max(length(wp - u_dynamic_gi.cam_pos_maxdist.xyz), 0.1);
  let view_dir = dynamic_gi_safe_normalize(u_dynamic_gi.cam_pos_maxdist.xyz - wp, wn);

  let trace_dims = vec2<i32>(textureDimensions(t_refl_raw, 0));
  let frame_u = u32(u_dynamic_gi.screen_frame.z);
  let ds_cfg = select(u32(u_dynamic_gi.refl_extra.x + 0.5), 2u, u_dynamic_gi.refl_extra.x < 0.5);
  let is_full_res = (ds_cfg == 1u) && (trace_dims.x == dims.x && trace_dims.y == dims.y);
  let skip_denoise = (u32(max(u_dynamic_gi.refl_extra.w, 0.0) + 0.5) & 4u) != 0u;

  var c_lit = vec3<f32>(0.0);
  var best_tc = select(clamp(p / 2, vec2<i32>(0), trace_dims - vec2<i32>(1)), p, is_full_res);
  var best_hit_t = max(u_dynamic_gi.cam_pos_maxdist.w, 12.0);

  if (is_full_res) {
    // (1x1 full-res): direct 1:1 sample.
    let c_ray = textureLoad(t_refl_ray, p, 0);
    let c_raw = textureLoad(t_refl_raw, p, 0);
    let c_finite = all((c_raw >= vec4<f32>(-1e30)) & (c_raw <= vec4<f32>(1e30)));
    if (c_ray.w <= 0.0 || !c_finite || c_raw.r < 0.0) {
      textureStore(out_refl_resolved, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
      return;
    }
    best_tc = p;
    best_hit_t = dynamic_gi_sanitize_f32(c_raw.a, 0.0, 65000.0, best_hit_t);
    //skip spatial reconstruction completely on 1x1 full-res mirrors (roughness <= 0.05)
    // or when skip_denoise is set (1x1 SLW mirror rays with inv_pdf = 0.0001).
    if (skip_denoise) {
      textureStore(out_refl_resolved, p, vec4<f32>(dynamic_gi_sanitize_rgb(c_raw.rgb), best_hit_t));
      return;
    }
    if (roughness <= 0.05) {
      textureStore(out_refl_resolved, p, vec4<f32>(dynamic_gi_sanitize_rgb(c_raw.rgb), best_hit_t));
      return;
    }
    c_lit = refl_rgb_to_ds(dynamic_gi_sanitize_rgb(c_raw.rgb));
  } else {
    // Step 1: 2x2 tent bilinear reconstruction from 4-rooks jittered half-res samples.
    let tc00 = (max(p, vec2<i32>(1)) - vec2<i32>(1)) / 2;
    var c_wsum = 0.0;
    var best_w = -1.0;
    var fb_lit = vec3<f32>(0.0);
    var fb_best_d = 1e9;
    var fb_valid = false;
    var fb_tc = best_tc;
    var fb_hit_t = best_hit_t;

    for (var dy = 0; dy <= 1; dy = dy + 1) {
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let tc = tc00 + vec2<i32>(dx, dy);
        if (tc.x < 0 || tc.y < 0 || tc.x >= trace_dims.x || tc.y >= trace_dims.y) {
          continue;
        }
        let r_ray = textureLoad(t_refl_ray, tc, 0);
        if (r_ray.w <= 0.0) {
          continue;
        }
        let r_raw = textureLoad(t_refl_raw, tc, 0);
        if (r_raw.r < 0.0 || !all((r_raw >= vec4<f32>(-1e30)) & (r_raw <= vec4<f32>(1e30)))) {
          continue;
        }
        let j_off = select(refl_tile_jitter(tc, frame_u), vec2<i32>(0, 0), skip_denoise);
        let sp = min(tc * 2 + j_off, d_dims - vec2<i32>(1));
        let sd = textureLoad(t_depth, sp, 0);
        if (sd <= 0.0) {
          continue;
        }
        let s_duv = (vec2<f32>(sp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
        let swp = dynamic_gi_reconstruct_world(s_duv, sd, u_dynamic_gi.inv_view_proj);
        let plane_d = abs(dot(swp - wp, wn)) / cam_dist;
        let r_ds = refl_rgb_to_ds(r_raw.rgb);
        if (plane_d < fb_best_d) {
          fb_best_d = plane_d;
          fb_lit = r_ds;
          fb_tc = tc;
          fb_hit_t = r_raw.a;
          fb_valid = true;
        }
        let to_s = sp - p;
        let tw = max(2.0 - abs(f32(to_s.x)), 0.0) * max(2.0 - abs(f32(to_s.y)), 0.0);
        let w_plane = exp2(-1000.0 * plane_d * plane_d);
        let w = tw * w_plane;
        if (w > 1e-4) {
          c_lit += r_ds * w;
          c_wsum += w;
          if (w > best_w) {
            best_w = w;
            best_tc = tc;
            best_hit_t = r_raw.a;
          }
        }
      }
    }

    if (c_wsum > 1e-4) {
      c_lit = c_lit / c_wsum;
    } else if (fb_valid) {
      c_lit = fb_lit;
      best_tc = fb_tc;
      best_hit_t = fb_hit_t;
    } else {
      textureStore(out_refl_resolved, p, vec4<f32>(-1.0, -1.0, -1.0, 0.0));
      return;
    }
  }

  var min_hit_t = best_hit_t;

  // Step 2: 5-tap Spatial Reconstruction (D_GGX / RayPDF) for glossy surfaces (skips mirrors & skip_denoise).
  let ds_f = select(2.0, 1.0, is_full_res);
  let kernel_radius = select(0.0, ds_f * 4.0 * saturate(roughness * 8.0), !skip_denoise && roughness > 0.05);
  if (kernel_radius > ds_f) {
    let eff_r = clamp(roughness, 0.04, 1.0);
    let a = eff_r * eff_r;
    let a2 = a * a;
    let c_ray = textureLoad(t_refl_ray, best_tc, 0);
    let h_c = dynamic_gi_safe_normalize(view_dir + c_ray.xyz, wn);
    let c_sw = max(refl_d_ggx(a2, max(dot(wn, h_c), 0.0)) * max(c_ray.w, 1e-5), 0.001);
    var accum_lit = c_lit * c_sw;
    var accum_w = c_sw;

    var n_lit = vec3<f32>(0.0);
    var n_w = 0.0;
    let seed = dynamic_gi_pcg3d(vec3<u32>(bitcast<u32>(p.x), bitcast<u32>(p.y), frame_u & 7u));
    let rot_u = vec2<f32>(f32(seed.x & 0xffffu), f32(seed.y & 0xffffu)) * (1.0 / 65536.0);

    for (var ni = 0u; ni < 4u; ni = ni + 1u) {
      let h2 = fract(dynamic_gi_hammersley(ni, 4u) + rot_u);
      let n_off = refl_concentric_disk(h2) * kernel_radius;
      let n_sc = vec2<i32>(round(vec2<f32>(p) + n_off));
      let n_tc = select(n_sc / 2, n_sc, is_full_res);
      if (n_tc.x < 0 || n_tc.y < 0 || n_tc.x >= trace_dims.x || n_tc.y >= trace_dims.y) {
        continue;
      }
      let n_ray = textureLoad(t_refl_ray, n_tc, 0);
      if (n_ray.w <= 0.0) {
        continue;
      }
      let n_raw = textureLoad(t_refl_raw, n_tc, 0);
      if (n_raw.r < 0.0 || !all((n_raw >= vec4<f32>(-1e30)) & (n_raw <= vec4<f32>(1e30)))) {
        continue;
      }
      let n_joff = select(refl_tile_jitter(n_tc, frame_u), vec2<i32>(0, 0), skip_denoise);
      let n_sp = select(
        min(n_tc * 2 + n_joff, d_dims - vec2<i32>(1)),
        min(n_tc, d_dims - vec2<i32>(1)),
        is_full_res,
      );
      let n_d = textureLoad(t_depth, n_sp, 0);
      if (n_d <= 0.0) {
        continue;
      }
      let n_duv = (vec2<f32>(n_sp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let n_wp = dynamic_gi_reconstruct_world(n_duv, n_d, u_dynamic_gi.inv_view_proj);
      let plane_d = abs(dot(n_wp - wp, wn)) / cam_dist;
      if (plane_d > 0.05) {
        continue;
      }
      let trace_t = min(n_raw.a, best_hit_t);
      let n_hit_pos = n_wp + n_ray.xyz * trace_t;
      let to_hit = n_hit_pos - wp;
      let dist_hit = length(to_hit);
      let dir_to_hit = select(n_ray.xyz, to_hit / dist_hit, dist_hit > 1e-4);
      let h_n = dynamic_gi_safe_normalize(view_dir + dir_to_hit, wn);
      let sw = refl_d_ggx(a2, max(dot(wn, h_n), 0.0)) * n_ray.w;
      if (sw > 1e-6) {
        n_lit += refl_rgb_to_ds(n_raw.rgb) * sw;
        n_w += sw;
        min_hit_t = min(min_hit_t, trace_t);
      }
    }

    // SpatialReconstructionMinWeight (0.05): keep neighbor floor when BRDF weights are tiny.
    let min_nw = 0.05 * c_sw;
    if (n_w > 1e-6 && min_nw > n_w) {
      n_lit = (n_lit / n_w) * min_nw;
      n_w = min_nw;
    }
    c_lit = (accum_lit + n_lit) / max(accum_w + n_w, 1e-6);
  }

  let out_rgb = dynamic_gi_sanitize_rgb(refl_ds_to_rgb(c_lit));
  let safe_min_hit = dynamic_gi_sanitize_f32(min_hit_t, 0.0, 65000.0, best_hit_t);
  textureStore(out_refl_resolved, p, vec4<f32>(out_rgb, safe_min_hit));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  refl_resolve_pixel(vec2<i32>(gid.xy));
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
  refl_resolve_pixel(tile_xy * 8 + vec2<i32>(lid.xy));
}
