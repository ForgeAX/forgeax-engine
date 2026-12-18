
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
// Declared for LUMEN_RC_SAMPLING_WGSL parser visibility; pruned by wgpu auto-BGL when unused.
@group(0) @binding(8) var t_rc_final_rad: texture_2d<f32>;

__FX_TPL_1__

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let px = vec2<i32>(gid.xy);
  if (px.x >= 256 || px.y >= 128) {
    return;
  }
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  if (mode_code == 0u || u_rc.params2.y == 0u) {
    textureStore(out_translucency_gi, px, vec4<f32>(0.0));
    return;
  }

  let tile_x = px.x >> 5;
  let tile_y = px.y >> 5;
  let vx = px.x & 31;
  let vy = px.y & 31;
  let vz = tile_y * 8 + tile_x;

  let vol_origin = floor((u_lumen.cam_pos_maxdist.xyz - vec3<f32>(24.0)) / 1.5) * 1.5;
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
  for (var i = 0u; i < 6u; i = i + 1u) {
    let d = dirs[i];
    let s = sample_rc_irradiance_field(wp, d, d, u_lumen);
    if (s.a > 0.001) {
      irr_sum += max(s.rgb, vec3<f32>(0.0)) * s.a;
      w_sum += s.a;
      max_cov = max(max_cov, s.a);
    }
  }

  var out_irr = vec3<f32>(0.0);
  var out_cov = 0.0;
  if (w_sum > 1e-4) {
    out_irr = (irr_sum / w_sum) * max(u_lumen.gi_params.x, 0.0);
    out_cov = clamp(max_cov, 0.0, 1.0);
  }
  out_irr = select(vec3<f32>(0.0), min(out_irr, vec3<f32>(65000.0)), out_irr >= vec3<f32>(0.0));
  textureStore(out_translucency_gi, px, vec4<f32>(out_irr, out_cov));
}
