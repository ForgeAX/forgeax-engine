
// Pass 4F: Scatter-Composite Importance-Sampled Rays into 8x8 or 16x16 Octahedral Screen Probes
// with UE 5.9.0 DITHER_TRACE_DIRECTIONS blue-noise oct jitter and ZERO probe-level 0.5 recursive EMA.
// Packs ScreenProbeMoving fraction into sp_probe_hdr1[probe_idx].w for spatial filtering & FastUpdateMode.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<storage, read> sp_trace_rad: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> sp_ray_meta: array<u32>;
@group(0) @binding(3) var<storage, read> sp_ctrl: array<u32>;
@group(0) @binding(4) var<storage, read_write> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(5) var out_sp_oct: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var<storage, read> sp_adaptive_tile: array<u32>;
@group(0) @binding(7) var out_sp_hit_dist: texture_storage_2d<r8unorm, write>;

// UE 5.9.0 LumenScreenProbeFiltering.usf:79-85,118:
// Post-weight MaxRayIntensity = 10.0; scale 2^18 keeps worst-case 256-ray 16x16 scatter well under u32 max.
const SP_MAX_RAY_INTENSITY: f32 = 10.0;
const SP_RAD_FIXED_SCALE: f32 = 262144.0;

fn sp_tile_jitter(frame_u: u32, tile_size: i32) -> vec2<i32> {
  let s = lumen_sobol8(frame_u);
  return clamp(vec2<i32>(floor(s * f32(tile_size))), vec2<i32>(0), vec2<i32>(tile_size - 1));
}

// UE 5.9.0 LumenScreenProbeTracingCommon.ush:49 EncodeProbeHitDistanceForFiltering:
// 0.0 encodes invalid/uncovered texels; valid hit distances use sqrt encoding in [1/255, 1.0]
// for high near-field precision in read-only r8unorm across all spatial filter passes.
fn sp_encode_hit_dist(hit_dist: f32, max_dist: f32) -> f32 {
  if (hit_dist < 0.0) {
    return 0.0;
  }
  return clamp(sqrt(saturate(hit_dist / max(max_dist, 1e-4))), 1.0 / 255.0, 1.0);
}

var<workgroup> wg_acc_r: array<atomic<u32>, 256>;
var<workgroup> wg_acc_g: array<atomic<u32>, 256>;
var<workgroup> wg_acc_b: array<atomic<u32>, 256>;
var<workgroup> wg_acc_w: array<atomic<u32>, 256>;
var<workgroup> wg_min_t: array<atomic<u32>, 256>;
var<workgroup> wg_moving_cnt: atomic<u32>;
var<workgroup> wg_traced_cnt: atomic<u32>;
var<workgroup> wg_hdr1: vec4<f32>;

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

  let tile_size_u = select(u32(u_lumen.sp_scalability.x + 0.5), 16u, u_lumen.sp_scalability.x < 1.0);
  let oct_res = select(u32(u_lumen.sp_scalability.y + 0.5), 8u, u_lumen.sp_scalability.y < 1.0);
  let oct_i = i32(oct_res);
  let oct_f = f32(oct_res);
  let sub_n = select(1u, 2u, oct_res == 16u);
  let sub_total = sub_n * sub_n;
  let rays_per_probe = oct_res * oct_res;

  let uniform_count = u32(grid_w * grid_h);
  let probe_idx = u32(pc.y * grid_w + pc.x);
  let total_probes = uniform_count + min(sp_ctrl[1], max_adaptive);
  let flat = lid.y * 8u + lid.x;
  let frame_u = u32(u_lumen.screen_frame.z);
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);

  if (probe_idx >= total_probes) {
    for (var sub = 0u; sub < sub_total; sub = sub + 1u) {
      let ox = (sub & 1u) * 8u + lid.x;
      let oy = (sub >> 1u) * 8u + lid.y;
      let oct_px = pc * oct_i + vec2<i32>(i32(ox), i32(oy));
      textureStore(out_sp_oct, oct_px, vec4<f32>(0.0));
      textureStore(out_sp_hit_dist, oct_px, vec4<f32>(0.0));
    }
    return;
  }
  var tile_c = pc;
  if (probe_idx >= uniform_count) {
    let packed_px = sp_adaptive_tile[probe_idx - uniform_count];
    let apx = vec2<i32>(i32(packed_px & 0xffffu), i32((packed_px >> 16u) & 0xffffu));
    let tile_size = i32(tile_size_u);
    let tile_jit = sp_tile_jitter(frame_u, tile_size);
    tile_c = clamp((apx - tile_jit) / tile_size, vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
  }

  for (var sub = 0u; sub < sub_total; sub = sub + 1u) {
    let slot = sub * 64u + flat;
    atomicStore(&wg_acc_r[slot], 0u);
    atomicStore(&wg_acc_g[slot], 0u);
    atomicStore(&wg_acc_b[slot], 0u);
    atomicStore(&wg_acc_w[slot], 0u);
    atomicStore(&wg_min_t[slot], bitcast<u32>(max_dist));
  }
  if (flat == 0u) {
    atomicStore(&wg_moving_cnt, 0u);
    atomicStore(&wg_traced_cnt, 0u);
    wg_hdr1 = sp_probe_hdr1[probe_idx];
  }
  workgroupBarrier();

  let base_valid = floor(wg_hdr1.w + 0.001);
  if (base_valid >= 0.5) {
    let texel_center = lumen_probe_texel_center(tile_c, frame_u);
    let bn = lumen_upsample_blue_noise(tile_c + vec2<i32>(29, 47), frame_u + 4u);
    for (var sub = 0u; sub < sub_total; sub = sub + 1u) {
      let ray_slot = probe_idx * rays_per_probe + sub * 64u + flat;
      let rinfo = sp_ray_meta[ray_slot];
      let is_active = (rinfo >> 16u) & 1u;
      if (is_active != 0u) {
        let rx = rinfo & 0x3fu;
        let ry = (rinfo >> 6u) & 0x3fu;
        let lvl = (rinfo >> 12u) & 0xfu;
        let shift = 2u - lvl;
        let mip_size = oct_f * f32(1u << shift);
        let sample_weight = (oct_f / mip_size) * (oct_f / mip_size);

        let tr_raw = sp_trace_rad[ray_slot];
        let tr = vec4<f32>(lumen_sanitize_rgb(tr_raw.rgb), tr_raw.a);
        let tr_a_finite = (tr.a >= -1e30) && (tr.a <= 1e30);
        let hit_t = select(0.0, clamp(abs(tr.a), 0.0, max_dist), tr_a_finite);
        if (hit_t > 1e-4) {
          atomicAdd(&wg_traced_cnt, 1u);
          if (tr.a < 0.0) {
            atomicAdd(&wg_moving_cnt, 1u);
          }
          // UE 5.9.0 DITHER_TRACE_DIRECTIONS (LumenScreenProbeFiltering.usf:95-103):
          let gather_f = (vec2<f32>(f32(rx), f32(ry)) + texel_center) * (oct_f / mip_size) - vec2<f32>(0.5);
          let dither_i = vec2<i32>(floor(gather_f)) + select(vec2<i32>(1, 1), vec2<i32>(0, 0), fract(gather_f) < bn);
          let wrapped = oct_wrap_n(dither_i, oct_i);
          let p_idx = u32(wrapped.y) * oct_res + u32(wrapped.x);

          // UE 5.9.0 LumenScreenProbeFiltering.usf:79-85: apply MaxRayIntensity (10.0) AFTER
          // multiplying by sample_weight so subdivided rays (weight 0.25) preserve 4x energy.
          let weighted_rad = max(tr.rgb, vec3<f32>(0.0)) * sample_weight;
          let w_rad = lumen_clamp_ray_intensity(weighted_rad, SP_MAX_RAY_INTENSITY);
          let q_r = u32(clamp(w_rad.r * SP_RAD_FIXED_SCALE + 0.5, 0.0, 16777216.0));
          let q_g = u32(clamp(w_rad.g * SP_RAD_FIXED_SCALE + 0.5, 0.0, 16777216.0));
          let q_b = u32(clamp(w_rad.b * SP_RAD_FIXED_SCALE + 0.5, 0.0, 16777216.0));
          atomicAdd(&wg_acc_r[p_idx], q_r);
          atomicAdd(&wg_acc_g[p_idx], q_g);
          atomicAdd(&wg_acc_b[p_idx], q_b);
          atomicAdd(&wg_acc_w[p_idx], 1u);
          atomicMin(&wg_min_t[p_idx], bitcast<u32>(clamp(hit_t, 0.0, max_dist)));
        }
      }
    }
  }
  workgroupBarrier();

  let inv_scale = 1.0 / SP_RAD_FIXED_SCALE;
  for (var sub = 0u; sub < sub_total; sub = sub + 1u) {
    let ox = (sub & 1u) * 8u + lid.x;
    let oy = (sub >> 1u) * 8u + lid.y;
    let p_idx = oy * oct_res + ox;
    let oct_px = pc * oct_i + vec2<i32>(i32(ox), i32(oy));
    let any_valid = atomicLoad(&wg_acc_w[p_idx]) > 0u;
    if (base_valid < 0.5 || !any_valid) {
      textureStore(out_sp_oct, oct_px, vec4<f32>(0.0));
      textureStore(out_sp_hit_dist, oct_px, vec4<f32>(0.0));
    } else {
      let curr_rad = vec3<f32>(
        f32(atomicLoad(&wg_acc_r[p_idx])),
        f32(atomicLoad(&wg_acc_g[p_idx])),
        f32(atomicLoad(&wg_acc_b[p_idx])),
      ) * inv_scale;
      let quant_rad = lumen_quantize_fp16(curr_rad, lumen_ign(vec2<f32>(oct_px), u_lumen.screen_frame.z));
      let min_hit_dist = bitcast<f32>(atomicLoad(&wg_min_t[p_idx]));
      let enc_hit_dist = sp_encode_hit_dist(min_hit_dist, max_dist);
      // Pure current-frame probe radiance with strict valid flag in .a (0.0 / 1.0);
      // sqrt-encoded hit distance is stored once in separate read-only r8unorm out_sp_hit_dist.
      textureStore(out_sp_oct, oct_px, vec4<f32>(quant_rad, 1.0));
      textureStore(out_sp_hit_dist, oct_px, vec4<f32>(enc_hit_dist, 0.0, 0.0, 1.0));
    }
  }

  if (flat == 0u && base_valid >= 0.5) {
    let traced = max(f32(atomicLoad(&wg_traced_cnt)), 1.0);
    let moving_frac = clamp(f32(atomicLoad(&wg_moving_cnt)) / traced, 0.0, 0.999);
    sp_probe_hdr1[probe_idx] = vec4<f32>(wg_hdr1.xyz, base_valid + moving_frac);
  }
}
