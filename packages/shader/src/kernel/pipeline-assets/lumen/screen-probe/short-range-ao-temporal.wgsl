
// [Bypassed in lumen-hwrt-feature.ts to eliminate double temporal EMA — UE 5.9.0 P0-A #4]
// Short-Range AO and bent normal are now temporally accumulated ONCE at full resolution inside
// gi-resolve.wgsl tied to FastUpdateMode (matching LumenScreenProbeGatherTemporal.usf:529-534).
// Retained as a valid WGSL asset solely for backward export compatibility.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_short_ao_raw: texture_2d<f32>;
@group(0) @binding(2) var t_short_ao_hist: texture_2d<f32>;
@group(0) @binding(3) var t_depth: texture_depth_2d;
@group(0) @binding(4) var t_scene_velocity: texture_2d<u32>;
@group(0) @binding(5) var out_short_ao: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_ao: array<vec4<f32>, 100>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(global_invocation_id) gid: vec3<u32>,
) {
  let out_dims = vec2<i32>(textureDimensions(out_short_ao));
  let base_px = vec2<i32>(wid.xy * 8u) - vec2<i32>(1, 1);
  let flat = lid.y * 8u + lid.x;

  // Cooperatively populate 10x10 shared tile (100 entries across 64 threads).
  for (var idx = flat; idx < 100u; idx = idx + 64u) {
    let lx = i32(idx % 10u);
    let ly = i32(idx / 10u);
    let sp = clamp(base_px + vec2<i32>(lx, ly), vec2<i32>(0), out_dims - vec2<i32>(1));
    wg_ao[idx] = textureLoad(t_short_ao_raw, sp, 0);
  }
  workgroupBarrier();

  let px = vec2<i32>(gid.xy);
  if (px.x >= out_dims.x || px.y >= out_dims.y) {
    return;
  }

  let sx = i32(lid.x) + 1;
  let sy = i32(lid.y) + 1;
  let curr = wg_ao[u32(sy * 10 + sx)];
  if (curr.w <= 1e-3 || u_lumen.refl_params.w <= 0.5) {
    textureStore(out_short_ao, px, curr);
    return;
  }

  // Compute 3x3 depth-aware neighborhood mean & stddev for (bent_oct.xy, ao).
  var m1 = vec3<f32>(0.0);
  var m2 = vec3<f32>(0.0);
  var w_sum = 0.0;
  let d_thresh = max(curr.w * 0.08, 0.06);
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let s = wg_ao[u32((sy + dy) * 10 + (sx + dx))];
      if (s.w > 1e-3 && abs(s.w - curr.w) < d_thresh) {
        m1 += s.xyz;
        m2 += s.xyz * s.xyz;
        w_sum += 1.0;
      }
    }
  }
  let mean = select(curr.xyz, m1 / w_sum, w_sum > 0.5);
  let variance = max(select(vec3<f32>(0.0), m2 / w_sum - mean * mean, w_sum > 0.5), vec3<f32>(0.0));
  let extent = sqrt(variance) * 1.5 + vec3<f32>(0.03, 0.03, 0.02);
  let clamp_min = mean - extent;
  let clamp_max = mean + extent;

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(px * 2, vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_short_ao, px, curr);
    return;
  }
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let reproj = lumen_reproject_pixel(depth_uv, depth, t_scene_velocity, u_lumen);
  var out_xyz = curr.xyz;

  if (reproj.valid) {
    let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
    let exp_prev_d = max(length(wp - u_lumen.prev_cam_pos.xyz), 0.1);
    // Half-res texel px samples full-res pixel dp = px * 2 whose UV center is (px + 0.25) / out_dims;
    // subtract 0.25 so static reprojection lands exactly on px with zero bilinear drift.
    let hp_f = reproj.prev_uv * vec2<f32>(out_dims) - vec2<f32>(0.25);
    let hbase = vec2<i32>(floor(hp_f));
    let hfrac = saturate(fract(hp_f));
    var h_sum = vec3<f32>(0.0);
    var hw_sum = 0.0;
    let hd_thresh = max(exp_prev_d * select(0.04, 0.10, reproj.has_obj_vel), 0.04);
    for (var hy = 0; hy <= 1; hy = hy + 1) {
      let wy = select(1.0 - hfrac.y, hfrac.y, hy == 1);
      for (var hx = 0; hx <= 1; hx = hx + 1) {
        let wx = select(1.0 - hfrac.x, hfrac.x, hx == 1);
        let hp = clamp(hbase + vec2<i32>(hx, hy), vec2<i32>(0), out_dims - vec2<i32>(1));
        let hs = textureLoad(t_short_ao_hist, hp, 0);
        if (hs.w > 1e-3 && abs(hs.w - exp_prev_d) < hd_thresh) {
          let bw = wx * wy;
          h_sum += hs.xyz * bw;
          hw_sum += bw;
        }
      }
    }
    if (hw_sum > 1e-3) {
      let hist_clamped = clamp(h_sum / hw_sum, clamp_min, clamp_max);
      // UE 5.9.0 MaxFramesAccumulated = 10 -> steady-state alpha = 1 / 11 (~0.091).
      out_xyz = mix(hist_clamped, curr.xyz, 1.0 / 11.0);
    }
  }

  let bent_unit = oct_decode(clamp(out_xyz.xy, vec2<f32>(-1.0), vec2<f32>(1.0)));
  textureStore(out_short_ao, px, vec4<f32>(oct_encode(bent_unit), clamp(out_xyz.z, 0.05, 1.0), curr.w));
}
