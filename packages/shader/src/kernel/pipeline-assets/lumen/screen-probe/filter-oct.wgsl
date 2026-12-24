
// Pass 4G (x3): UE 5.8.1 LumenScreenProbeFiltering.usf ScreenProbeFilterGatherTracesCS
// - 4 cardinal taps x 3 passes (expand to 12 taps ONLY when ScreenProbeMoving > 0.01 or disoccluded)
// - Clarberg Equal-Area octahedral ray direction, MaxRadianceHitAngle = 10 deg
// - Allows valid coplanar neighbors to fill invalid/uncovered center oct texels
// - Supports Adaptive Screen Probes (filters against surrounding uniform tile neighbors)
// - Pass 2 writes directly to spOctHistWrite so post-spatial history feeds next-frame IS PDF.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_sp_oct_in: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> sp_probe_hdr0: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> sp_adaptive_tile: array<u32>;
@group(0) @binding(5) var<storage, read> sp_ctrl: array<u32>;
@group(0) @binding(6) var out_sp_oct: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var<storage, read> sp_adaptive_header: array<u32>;
@group(0) @binding(8) var<storage, read> sp_adaptive_indices: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let atlas_h = i32(u_lumen.rc_origin0.x + 0.5);
  let max_adaptive = u32(u_lumen.rc_origin0.y + 0.5);
  let pc = vec2<i32>(wid.xy);
  if (pc.x >= grid_w || pc.y >= atlas_h) {
    return;
  }

  let uniform_count = u32(grid_w * grid_h);
  let probe_idx = u32(pc.y * grid_w + pc.x);
  let total_probes = uniform_count + min(sp_ctrl[1], max_adaptive);
  let oct_px = pc * 8 + vec2<i32>(lid.xy);
  if (probe_idx >= total_probes) {
    textureStore(out_sp_oct, oct_px, vec4<f32>(0.0));
    return;
  }

  let c1 = sp_probe_hdr1[probe_idx];
  let cs = textureLoad(t_sp_oct_in, oct_px, 0);
  if (c1.w < 0.5) {
    textureStore(out_sp_oct, oct_px, vec4<f32>(0.0));
    return;
  }

  let c0 = sp_probe_hdr0[probe_idx];
  let cp = c0.xyz;
  let c_depth = max(c0.w, 0.25);
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  let frame_u = u32(u_lumen.screen_frame.z);

  var tile_c = pc;
  if (probe_idx >= uniform_count) {
    let packed_px = sp_adaptive_tile[probe_idx - uniform_count];
    tile_c = vec2<i32>(i32((packed_px & 0xffffu) >> 4u), i32(((packed_px >> 16u) & 0xffffu) >> 4u));
  }

  let jit = lumen_probe_jitter(tile_c, lid.xy, frame_u);
  let cone_dir = rc_equi_area_decode((vec2<f32>(lid.xy) + jit) * 0.125);
  let inv_max_angle = 1.0 / (10.0 * PI / 180.0);

  let b_disocc = c1.w >= 2.0;
  let probe_moving = saturate(select(c1.w - 1.0, c1.w - 2.0, b_disocc));
  // UE 5.9.0 LumenScreenProbeFiltering.usf:424-484: expand spatial filter to 12 taps and relax
  // angle weight whenever temporal accumulation is reduced (moving hits or lighting jump tail).
  let global_fast = select(clamp(u_lumen.pre_exposure.w, 0.0, 0.9), 0.0, u_lumen.pre_exposure.w >= 0.99);
  let local_fast_amt = clamp(u_lumen.rc_origin0.w, 0.0, 0.9);
  let in_local_jump =
    local_fast_amt > 0.1 &&
    u_lumen.local_dirty_sphere.w > 0.0 &&
    length(cp - u_lumen.local_dirty_sphere.xyz) <= u_lumen.local_dirty_sphere.w;
  let expand_12 = probe_moving > 0.01 || global_fast > 0.1 || in_local_jump;
  let relax_angle = b_disocc || expand_12;

  let center_valid = cs.a > 0.0005;
  var rad_sum = select(vec3<f32>(0.0), cs.rgb, center_valid);
  var w_sum = select(0.0, 1.0, center_valid);
  let out_hit_a = cs.a;
  var offsets = array<vec2<i32>, 12>(
    vec2<i32>(-1, 0),
    vec2<i32>(1, 0),
    vec2<i32>(0, -1),
    vec2<i32>(0, 1),
    vec2<i32>(-1, 1),
    vec2<i32>(1, 1),
    vec2<i32>(-1, -1),
    vec2<i32>(1, -1),
    vec2<i32>(-2, 0),
    vec2<i32>(2, 0),
    vec2<i32>(0, -2),
    vec2<i32>(0, 2),
  );
  let tap_count = select(4, 12, expand_12);
  for (var i = 0; i < tap_count; i = i + 1) {
    let nc = tile_c + offsets[i];
    if (nc.x < 0 || nc.x >= grid_w || nc.y < 0 || nc.y >= grid_h) {
      continue;
    }
    let nidx = u32(nc.y * grid_w + nc.x);
    var best_nc = nc;
    var best_nidx = nidx;
    var best_pos_w = 0.0;
    let n1 = sp_probe_hdr1[nidx];
    if (n1.w >= 0.5) {
      let n0 = sp_probe_hdr0[nidx];
      // UE 5.9.0 depth-only GetFilterPositionWeight (immune to normal-mapped geometry breakup).
      let rel_d = abs(n0.w - c0.w) / c_depth;
      best_pos_w = exp2(-1000.0 * rel_d * rel_d);
    }
    // UE 5.9.0 FILTER_SEARCH_ADAPTIVE_PROBES (LumenScreenProbeFiltering.usf:318-344):
    // When uniform neighbor lies on a different depth plane (e.g. foreground banner vs background wall),
    // search that tile's adaptive probes so background probes share radiance cleanly instead of going unfiltered.
    if (best_pos_w < 0.05) {
      let num_adapt = min(sp_adaptive_header[nidx], 2u);
      for (var a = 0u; a < num_adapt; a = a + 1u) {
        let a_idx = sp_adaptive_indices[nidx * 2u + a];
        let g_idx = uniform_count + a_idx;
        if (g_idx >= total_probes) {
          continue;
        }
        let an1 = sp_probe_hdr1[g_idx];
        if (an1.w < 0.5) {
          continue;
        }
        let an0 = sp_probe_hdr0[g_idx];
        let arel_d = abs(an0.w - c0.w) / c_depth;
        let apos_w = exp2(-1000.0 * arel_d * arel_d);
        if (apos_w > best_pos_w) {
          best_pos_w = apos_w;
          best_nidx = g_idx;
          best_nc = vec2<i32>(i32(g_idx % u32(grid_w)), i32(g_idx / u32(grid_w)));
        }
      }
    }
    if (best_pos_w <= 1e-4) {
      continue;
    }
    let ns = textureLoad(t_sp_oct_in, best_nc * 8 + vec2<i32>(lid.xy), 0);
    if (ns.a <= 0.0005) {
      continue;
    }
    let n0 = sp_probe_hdr0[best_nidx];
    let pos_w = best_pos_w;
    var angle_w = 1.0;
    if (!relax_angle && center_valid) {
      let n_hit_d = min(ns.a, cs.a) * max_dist;
      let n_hit_pos = n0.xyz + cone_dir * n_hit_d;
      let to_hit = n_hit_pos - cp;
      let to_hit_len = length(to_hit);
      if (to_hit_len > 1e-4) {
        let n_angle = acos(clamp(dot(to_hit / to_hit_len, cone_dir), -1.0, 1.0));
        angle_w = 1.0 - saturate(n_angle * inv_max_angle);
      }
    }
    let w = pos_w * angle_w;
    if (w > 1e-4) {
      rad_sum += ns.rgb * w;
      w_sum += w;
    }
  }
  let filt_rad = select(vec3<f32>(0.0), rad_sum / w_sum, w_sum > 1e-4);
  let quant_rad = lumen_quantize_fp16(filt_rad, lumen_ign(vec2<f32>(oct_px), u_lumen.screen_frame.z + 17.0));
  let final_a = select(out_hit_a, 0.002, !center_valid && w_sum > 1e-4);
  let out_val = select(vec4<f32>(0.0), vec4<f32>(quant_rad, final_a), w_sum > 1e-4);
  textureStore(out_sp_oct, oct_px, out_val);
}
