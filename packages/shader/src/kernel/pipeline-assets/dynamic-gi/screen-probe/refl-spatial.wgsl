
@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var t_refl_temp: texture_2d<f32>;
@group(0) @binding(2) var t_refl_meta: texture_2d<f32>;
@group(0) @binding(3) var t_depth: texture_depth_2d;
@group(0) @binding(4) var t_normal: texture_2d<f32>;
@group(0) @binding(5) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(6) var out_refl_filt: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var t_shading_aux: texture_2d<f32>;
// Bound only by cs_main_tiled (pruned from cs_main auto-BGL).
@group(0) @binding(8) var<storage, read> s_refl_tiles: array<u32>;

//full-res spatial filter, skips mirrors <= 1px,
// 2x2 quad-coherent Hammersley disk, disocclusion-only Karis tonemap.
fn sp_concentric_disk(u: vec2<f32>) -> vec2<f32> {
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

fn refl_spatial_pixel(p: vec2<i32>) {
  let dims = vec2<i32>(textureDimensions(out_refl_filt));
  if (p.x < 0 || p.y < 0 || p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  let center = textureLoad(t_refl_temp, p, 0);
  if (center.r < 0.0) {
    textureStore(out_refl_filt, p, vec4<f32>(0.0, 0.0, 0.0, -1.0));
    return;
  }

  let refl_meta = textureLoad(t_refl_meta, p, 0);
  let c_rgb = max(center.rgb, vec3<f32>(0.0));
  let c_ds = refl_rgb_to_ds(c_rgb);
  let c_luma = dynamic_gi_luma(c_ds);
  let std_dev = sqrt(max(center.a - c_luma * c_luma, 0.0));
  // MaxDisocclusionFrames = 2
  let disocc = 1.0 - saturate(refl_meta.x * 0.5);

  let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_refl_filt, p, vec4<f32>(0.0, 0.0, 0.0, -1.0));
    return;
  }

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let has_mr = mr_dims.x > 1 || mr_dims.y > 1;
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n4 = textureLoad(t_normal, np, 0);
  var roughness = clamp(raw_n4.w, 0.04, 1.0);
  var is_foliage = false;
  if (has_mr) {
    let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
    roughness = clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0);
    let shading_model = u32(max(raw_n4.w, 0.0) + 0.5);
    is_foliage = shading_model == DYNAMIC_GI_SM_TWO_SIDED_FOLIAGE;
    if (shading_model == DYNAMIC_GI_SM_CLEAR_COAT) {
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
  let base_max_rough = max(u_dynamic_gi.refl_params.y, 0.08);
  let refl_max_rough_foliage = select(
    min(base_max_rough, max(u_dynamic_gi.refl_extra.z, 0.0)),
    base_max_rough,
    u_dynamic_gi.refl_extra.x < 0.5 && u_dynamic_gi.refl_extra.z <= 0.0,
  );
  let max_rough = select(base_max_rough, refl_max_rough_foliage, is_foliage);
  let downsample_factor = select(u32(u_dynamic_gi.refl_extra.x + 0.5), 2u, u_dynamic_gi.refl_extra.x < 0.5);
  let skip_denoise = (u32(max(u_dynamic_gi.refl_extra.w, 0.0) + 0.5) & 4u) != 0u;
  let is_full_res_mirror = (downsample_factor == 1u) && (roughness <= 0.05);
  let kernel_radius = 8.0 * saturate(roughness * 8.0);
  let needs_filter =
    !skip_denoise &&
    !is_full_res_mirror &&
    (roughness < max_rough) &&
    (kernel_radius > 1.0) &&
    ((std_dev / max(c_luma, 0.1) > 0.5) || (disocc > 0.01));
  if (!needs_filter) {
    textureStore(out_refl_filt, p, vec4<f32>(c_rgb, refl_meta.y));
    return;
  }

  let wn = select(
    normalize(select(vec3<f32>(0.0, 1.0, 0.0), raw_n4.xyz, dot(raw_n4.xyz, raw_n4.xyz) > 1e-4)),
    dynamic_gi_decode_normal(raw_n4.xyz, u32(u_dynamic_gi.screen_frame.w + 0.5), u_dynamic_gi.inv_view),
    has_mr,
  );
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = dynamic_gi_reconstruct_world(depth_uv, depth, u_dynamic_gi.inv_view_proj);
  let cam_dist = max(length(wp - u_dynamic_gi.cam_pos_maxdist.xyz), 0.25);

  let lobe_half_angle = clamp((clamp(roughness * roughness * 1.4, 0.04, 1.2) + 0.01) * mix(1.0, 4.0, disocc), 0.01, PI * 0.5);
  let frame_u = u32(u_dynamic_gi.screen_frame.z);
  //2x2 quad-coherent seed for cache efficiency across full-res screen.
  let seed = dynamic_gi_pcg3d(vec3<u32>(u32(p.x & 1), u32(p.y & 1), frame_u & 7u));
  let rot_u = vec2<f32>(f32(seed.x & 0xffffu), f32(seed.y & 0xffffu)) * (1.0 / 65536.0);
  let tap_count = select(4u, 8u, disocc > 0.01);

  let karis_k = disocc;
  var sum_c = c_ds / (1.0 + karis_k * c_luma);
  var w_sum = 1.0;
  let inv_std = 1.0 / max(std_dev, 0.001);
  for (var i = 0u; i < tap_count; i = i + 1u) {
    let h2 = fract(dynamic_gi_hammersley(i, tap_count) + rot_u);
    let offset = vec2<i32>(round(sp_concentric_disk(h2) * kernel_radius));
    if (offset.x == 0 && offset.y == 0) {
      continue;
    }
    let sp = p + offset;
    if (sp.x < 0 || sp.y < 0 || sp.x >= dims.x || sp.y >= dims.y) {
      continue;
    }
    let s_raw = textureLoad(t_refl_temp, sp, 0);
    if (s_raw.r < 0.0) {
      continue;
    }
    let suv = (vec2<f32>(sp) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
    let sdp = clamp(vec2<i32>(suv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    let sd = textureLoad(t_depth, sdp, 0);
    if (sd <= 0.0) {
      continue;
    }
    let s_duv = (vec2<f32>(sdp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
    let swp = dynamic_gi_reconstruct_world(s_duv, sd, u_dynamic_gi.inv_view_proj);
    let plane_d = abs(dot(swp - wp, wn)) / cam_dist;
    let w_plane = exp2(-10000.0 * plane_d * plane_d);
    if (w_plane <= 1e-4) {
      continue;
    }
    let snp = clamp(vec2<i32>(suv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let raw_sn = textureLoad(t_normal, snp, 0).xyz;
    let sn = select(
      normalize(select(vec3<f32>(0.0, 1.0, 0.0), raw_sn, dot(raw_sn, raw_sn) > 1e-4)),
      dynamic_gi_decode_normal(raw_sn, u32(u_dynamic_gi.screen_frame.w + 0.5), u_dynamic_gi.inv_view),
      has_mr,
    );
    let n_ang = acos(clamp(dot(wn, sn), -1.0, 1.0));
    let w_norm = 1.0 - saturate(n_ang / lobe_half_angle);
    if (w_norm <= 1e-4) {
      continue;
    }
    let s_ds = refl_rgb_to_ds(s_raw.rgb);
    let s_luma = dynamic_gi_luma(s_ds);
    let w_luma = mix(exp2(-abs(s_luma - c_luma) * inv_std), 1.0, disocc);
    let w = w_plane * w_norm * w_luma;
    if (w > 1e-4) {
      sum_c += (s_ds / (1.0 + karis_k * s_luma)) * w;
      w_sum += w;
    }
  }
  let avg_c = sum_c / w_sum;
  let out_ds = avg_c / max(1.0 - karis_k * dynamic_gi_luma(avg_c), 0.02);
  let out_rgb = refl_ds_to_rgb(out_ds);
  textureStore(out_refl_filt, p, vec4<f32>(out_rgb, refl_meta.y));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  refl_spatial_pixel(vec2<i32>(gid.xy));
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
  refl_spatial_pixel(tile_xy * 8 + vec2<i32>(lid.xy));
}
