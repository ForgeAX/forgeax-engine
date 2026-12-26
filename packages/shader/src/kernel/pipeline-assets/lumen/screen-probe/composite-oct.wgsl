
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

// UE 5.9.0 LumenScreenProbeFiltering.usf:79-85,118:
// Post-weight MaxRayIntensity = 10.0, MaxValuePerThread / MaxRayIntensity (~6.71e6 -> 6.0e6 safe headroom).
const SP_MAX_RAY_INTENSITY: f32 = 10.0;
const SP_RAD_FIXED_SCALE: f32 = 6000000.0;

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

  if (probe_idx >= total_probes) {
    for (var sub = 0u; sub < sub_total; sub = sub + 1u) {
      let ox = (sub & 1u) * 8u + lid.x;
      let oy = (sub >> 1u) * 8u + lid.y;
      textureStore(out_sp_oct, pc * oct_i + vec2<i32>(i32(ox), i32(oy)), vec4<f32>(0.0));
    }
    return;
  }
  var tile_c = pc;
  if (probe_idx >= uniform_count) {
    let packed_px = sp_adaptive_tile[probe_idx - uniform_count];
    tile_c = vec2<i32>(
      i32((packed_px & 0xffffu) / tile_size_u),
      i32(((packed_px >> 16u) & 0xffffu) / tile_size_u),
    );
  }

  for (var sub = 0u; sub < sub_total; sub = sub + 1u) {
    let slot = sub * 64u + flat;
    atomicStore(&wg_acc_r[slot], 0u);
    atomicStore(&wg_acc_g[slot], 0u);
    atomicStore(&wg_acc_b[slot], 0u);
    atomicStore(&wg_acc_w[slot], 0u);
    atomicStore(&wg_min_t[slot], 65535u);
  }
  if (flat == 0u) {
    atomicStore(&wg_moving_cnt, 0u);
    atomicStore(&wg_traced_cnt, 0u);
    wg_hdr1 = sp_probe_hdr1[probe_idx];
  }
  workgroupBarrier();

  let base_valid = floor(wg_hdr1.w + 0.001);
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  if (base_valid >= 0.5) {
    let frame_u = u32(u_lumen.screen_frame.z);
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

        let tr = sp_trace_rad[ray_slot];
        let hit_t = abs(tr.a);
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
          atomicAdd(&wg_acc_r[p_idx], u32(w_rad.r * SP_RAD_FIXED_SCALE + 0.5));
          atomicAdd(&wg_acc_g[p_idx], u32(w_rad.g * SP_RAD_FIXED_SCALE + 0.5));
          atomicAdd(&wg_acc_b[p_idx], u32(w_rad.b * SP_RAD_FIXED_SCALE + 0.5));
          atomicAdd(&wg_acc_w[p_idx], 1u);
          atomicMin(&wg_min_t[p_idx], u32(clamp(hit_t / max_dist, 0.002, 1.0) * 65535.0));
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
    } else {
      let curr_rad = vec3<f32>(
        f32(atomicLoad(&wg_acc_r[p_idx])),
        f32(atomicLoad(&wg_acc_g[p_idx])),
        f32(atomicLoad(&wg_acc_b[p_idx])),
      ) * inv_scale;
      let quant_rad = lumen_quantize_fp16(curr_rad, lumen_ign(vec2<f32>(oct_px), u_lumen.screen_frame.z));
      let min_hit_norm = clamp(f32(atomicLoad(&wg_min_t[p_idx])) / 65535.0, 0.002, 1.0);
      // Pure current-frame probe radiance (NO probe-level 0.5 recursive EMA!).
      textureStore(out_sp_oct, oct_px, vec4<f32>(quant_rad, min_hit_norm));
    }
  }

  if (flat == 0u && base_valid >= 0.5) {
    let traced = max(f32(atomicLoad(&wg_traced_cnt)), 1.0);
    let moving_frac = clamp(f32(atomicLoad(&wg_moving_cnt)) / traced, 0.0, 0.999);
    sp_probe_hdr1[probe_idx] = vec4<f32>(wg_hdr1.xyz, base_valid + moving_frac);
  }
}
