
// Pass Translucency-GI: Camera-centered 32x32x32 world volume tiled into 256x128 (8x4 Z-slices).
// Evaluates Sparse Radiance Cache irradiance across 6 cardinal directions so translucent PBR,
// OIT, and Single-Layer Water surfaces receive real bounced Lumen GI with zero extra BGL changes.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(3) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(4) var t_rc_final_irr: texture_2d<f32>;
@group(0) @binding(5) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(6) var s_lin: sampler;
@group(0) @binding(7) var out_translucency_gi: texture_storage_2d<rgba16float, write>;
// UE 5.9.0 VolumetricFog Lumen GI injection buffer: 32x32x32 packed 2-band directional voxels + 1 header slot [32768].
@group(0) @binding(8) var<storage, read_write> out_translucency_gi_vol: array<vec4<u32>>;
// Declared for LUMEN_RC_SAMPLING_WGSL parser visibility; pruned by wgpu auto-BGL when unused.
@group(0) @binding(9) var t_rc_final_rad: texture_2d<f32>;

__FX_TPL_1__

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let px = vec2<i32>(gid.xy);
  if (px.x >= 256 || px.y >= 128) {
    return;
  }
  let tile_x = px.x >> 5;
  let tile_y = px.y >> 5;
  let vx = px.x & 31;
  let vy = px.y & 31;
  let vz = tile_y * 8 + tile_x;
  let vol_idx = (u32(vz) << 10u) | (u32(vy) << 5u) | u32(vx);
  let has_vol_buf = arrayLength(&out_translucency_gi_vol) >= 32769u;

  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  if (mode_code == 0u || u_rc.params2.y == 0u) {
    textureStore(out_translucency_gi, px, vec4<f32>(0.0));
    if (has_vol_buf) {
      out_translucency_gi_vol[vol_idx] = vec4<u32>(0u);
      if (px.x == 0 && px.y == 0) {
        out_translucency_gi_vol[32768u] = vec4<u32>(0u);
      }
    }
    return;
  }

  let vol_origin = floor((u_lumen.cam_pos_maxdist.xyz - vec3<f32>(24.0)) / 1.5) * 1.5;
  if (has_vol_buf && px.x == 0 && px.y == 0) {
    // Store translated-world origin + inv_extent so volume-integrate aligns with LWC/preViewTranslation.
    let tw_origin = vol_origin + u_lumen.rc_origin1.xyz;
    out_translucency_gi_vol[32768u] = vec4<u32>(
      bitcast<u32>(tw_origin.x),
      bitcast<u32>(tw_origin.y),
      bitcast<u32>(tw_origin.z),
      bitcast<u32>(1.0 / 48.0),
    );
  }
  let wp = vol_origin + (vec3<f32>(f32(vx), f32(vy), f32(vz)) + vec3<f32>(0.5)) * 1.5;

  let dirs = array<vec3<f32>, 6>(
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(0.0, -1.0, 0.0),
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(-1.0, 0.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
    vec3<f32>(0.0, 0.0, -1.0),
  );
  var irr_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  var max_cov = 0.0;
  var l1_dir_sum = vec3<f32>(0.0);
  var l1_w_sum = 0.0;
  for (var i = 0u; i < 6u; i = i + 1u) {
    let d = dirs[i];
    let s = sample_rc_irradiance_field(wp, d, d, u_lumen);
    if (s.a > 0.001) {
      let c = max(s.rgb, vec3<f32>(0.0));
      irr_sum += c * s.a;
      w_sum += s.a;
      max_cov = max(max_cov, s.a);
      let lum_w = lumen_luma(c) * s.a;
      l1_dir_sum += d * lum_w;
      l1_w_sum += lum_w;
    }
  }

  var out_irr = vec3<f32>(0.0);
  var out_cov = 0.0;
  var dir_l1 = vec3<f32>(0.0);
  if (w_sum > 1e-4) {
    out_irr = (irr_sum / w_sum) * max(u_lumen.gi_params.x, 0.0);
    out_cov = saturate(max_cov);
    if (l1_w_sum > 1e-5) {
      let raw_dir = l1_dir_sum / l1_w_sum;
      let dl = length(raw_dir);
      dir_l1 = select(raw_dir, raw_dir / dl, dl > 1.0);
    }
  }
  out_irr = select(vec3<f32>(0.0), min(out_irr, vec3<f32>(65000.0)), out_irr >= vec3<f32>(0.0));
  textureStore(out_translucency_gi, px, vec4<f32>(out_irr, out_cov));
  if (has_vol_buf) {
    out_translucency_gi_vol[vol_idx] = vec4<u32>(
      pack2x16float(out_irr.rg),
      pack2x16float(vec2<f32>(out_irr.b, out_cov)),
      pack2x16float(dir_l1.xy),
      pack2x16float(vec2<f32>(dir_l1.z, 0.0)),
    );
  }
}
