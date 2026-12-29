
// Pass TV-3: 2-Band RGB SH Integration + 3D Temporal Reprojection (UE 5.9.0
// TranslucencyVolumeIntegrateCS, LumenTranslucencyVolumeLighting.usf:245-330):
//   - Integrates 3x3 filtered trace radiance into canonical 2-band RGB SH (4*PI / N^2)
//   - Exports UNFILTERED (pre-temporal) dual 3D SH textures (out_gi0, out_gi1) for Volumetric Fog
//   - Runs 3D temporal reprojection (HistoryWeight = 0.9) into dual 3D history (out_hist0, out_hist1)
//   - Packs temporally filtered Ambient + Directional SH into 2D atlas (out_atlas_2d) for 4-BGL Forward/OIT/SLW.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<uniform> u_tv: TranslucencyVolumeUniforms;
@group(0) @binding(2) var t_vol_trace_rad: texture_3d<f32>;
@group(0) @binding(3) var t_hzb: texture_2d<f32>;
@group(0) @binding(4) var t_hist0: texture_3d<f32>;
@group(0) @binding(5) var t_hist1: texture_3d<f32>;
@group(0) @binding(6) var s_lin: sampler;
@group(0) @binding(7) var out_gi0: texture_storage_3d<rgba16float, write>;
@group(0) @binding(8) var out_gi1: texture_storage_3d<rgba16float, write>;
@group(0) @binding(9) var out_hist0: texture_storage_3d<rgba16float, write>;
@group(0) @binding(10) var out_hist1: texture_storage_3d<rgba16float, write>;
@group(0) @binding(11) var out_atlas_2d: texture_storage_2d<rgba16float, write>;

__FX_TPL_1__

@compute @workgroup_size(4, 4, 4)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (any(gid >= u_tv.grid_size.xyz)) {
    return;
  }

  let grid_w = i32(u_tv.grid_size.x);
  let grid_h = i32(u_tv.grid_size.y);
  let oct_res = max(u_tv.grid_size.w, 1u);
  let inv_oct = 1.0 / f32(oct_res);
  let one_over_pre_exp = select(1.0, u_lumen.pre_exposure.y, u_lumen.pre_exposure.y > 0.0);
  let gi_scale = max(u_lumen.gi_params.x, 0.0);

  var lighting = tv_sh_zero();
  var new_valid = false;

  if (u_tv.rc_params.z != 0u && tv_is_froxel_visible(gid, t_hzb)) {
    for (var oy = 0u; oy < oct_res; oy = oy + 1u) {
      for (var ox = 0u; ox < oct_res; ox = ox + 1u) {
        let px = vec3<i32>(
          i32(gid.x * oct_res + ox),
          i32(gid.y * oct_res + oy),
          i32(gid.z),
        );
        let trace_rad = lumen_sanitize_rgb(textureLoad(t_vol_trace_rad, px, 0).rgb * one_over_pre_exp);
        let probe_uv = (vec2<f32>(f32(ox), f32(oy)) + vec2<f32>(0.5)) * inv_oct;
        let cone_dir = rc_equi_area_decode(probe_uv);
        lighting = tv_sh_accum(lighting, tv_sh_basis(cone_dir), trace_rad);
      }
    }
    // UE 5.9.0 LumenTranslucencyVolumeLighting.usf:275-296:
    // Volumetric Fog consumes NormalizeFactor = PI / N^2 (matching 1/(4*PI) phase integration);
    // Translucent Surfaces multiply by TranslucencyVolumeIntensityScale = 4 afterward (4*PI / N^2).
    let norm_factor = PI * inv_oct * inv_oct * gi_scale;
    lighting = tv_sh_scale(lighting, norm_factor);
    new_valid = true;
  }

  // 1. Export UNFILTERED (pre-temporal) SH to Volumetric Fog (avoids double temporal lag).
  let unfilt_amb = lumen_sanitize_rgb(tv_encode_sh_ambient(lighting));
  let unfilt_dir = lumen_sanitize_signed_rgb(tv_encode_sh_directional(lighting));
  let raw_valid_f = select(0.0, 1.0, new_valid);
  let g_i = vec3<i32>(gid);
  textureStore(out_gi0, g_i, vec4<f32>(unfilt_amb, raw_valid_f));
  textureStore(out_gi1, g_i, vec4<f32>(unfilt_dir, 0.0));

  // UE 5.9.0 LumenTranslucencyVolumeLighting.usf:292: TranslucencyVolumeIntensityScale = 4.
  lighting = tv_sh_scale(lighting, 4.0);

  // 2. 3D Temporal Reprojection (UE HistoryWeight = 0.9) for Translucent Surfaces & SLW.
  var new_hist = lighting;
  var hist_valid = raw_valid_f;
  if (u_tv.depth_bias_params.w > 0.5 && u_tv.rc_params.z != 0u) {
    let cell_wp = tv_cell_world_pos(gid, vec3<f32>(0.5));
    let hist_uvw = tv_world_to_volume_uvw(cell_wp, u_tv.prev_unjittered_vp);
    if (hist_uvw.w > 0.5) {
      let hist_alpha = select(1.0, clamp(u_tv.depth_bias_params.z, 0.0, 1.0), new_valid);
      let half_tex = vec3<f32>(0.5) / max(vec3<f32>(u_tv.grid_size.xyz), vec3<f32>(1.0));
      let clamped_uvw = clamp(hist_uvw.xyz, half_tex, vec3<f32>(1.0) - half_tex);
      let prev0 = textureSampleLevel(t_hist0, s_lin, clamped_uvw, 0.0);
      let prev1 = textureSampleLevel(t_hist1, s_lin, clamped_uvw, 0.0);
      let prev_ok =
        (prev0.a > 0.01) &&
        all((prev0 >= vec4<f32>(-1e30)) & (prev0 <= vec4<f32>(1e30))) &&
        all((prev1 >= vec4<f32>(-1e30)) & (prev1 <= vec4<f32>(1e30)));
      if (prev_ok) {
        let hist_sh = tv_decode_sh(lumen_sanitize_rgb(prev0.rgb), lumen_sanitize_signed_rgb(prev1.rgb));
        let eff_alpha = clamp(hist_alpha * saturate(prev0.a), 0.0, 1.0);
        if (eff_alpha >= 0.9999) {
          new_hist = hist_sh;
        } else if (eff_alpha > 1e-6) {
          new_hist = tv_sh_mix(lighting, hist_sh, eff_alpha);
        }
        hist_valid = max(raw_valid_f, saturate(prev0.a) * hist_alpha);
      }
    }
  }

  let hist_amb = lumen_sanitize_rgb(tv_encode_sh_ambient(new_hist));
  let hist_dir = lumen_sanitize_signed_rgb(tv_encode_sh_directional(new_hist));
  let noise_rnd = lumen_ign(vec2<f32>(gid.xy), f32((gid.z * 8u + (u_tv.rc_params.y & 7u)) & 63u));
  let q_hist_amb = lumen_quantize_fp16(hist_amb, noise_rnd);
  textureStore(out_hist0, g_i, vec4<f32>(q_hist_amb, hist_valid));
  textureStore(out_hist1, g_i, vec4<f32>(hist_dir, 0.0));

  // 3. Pack temporally filtered Ambient (left half) + Directional (right half) into 2D atlas
  //    (8x4 Z-slice layout) for 4-BGL Forward PBR, OIT, and Single-Layer Water via t_ssao_mask.
  let tile_x = i32(gid.z & 7u);
  let tile_y = i32(gid.z >> 3u);
  let atlas_amb_px = vec2<i32>(tile_x * grid_w + i32(gid.x), tile_y * grid_h + i32(gid.y));
  let atlas_dir_px = vec2<i32>((8 + tile_x) * grid_w + i32(gid.x), tile_y * grid_h + i32(gid.y));
  // Encode dynamic zScale in unused alpha of dir pixel (0, 0, 0) for 2D-atlas translucent consumers.
  let dir_meta_a = select(0.0, u_tv.z_params.z, gid.x == 0u && gid.y == 0u && gid.z == 0u);
  textureStore(out_atlas_2d, atlas_amb_px, vec4<f32>(q_hist_amb, hist_valid));
  textureStore(out_atlas_2d, atlas_dir_px, vec4<f32>(hist_dir, dir_meta_a));
}
