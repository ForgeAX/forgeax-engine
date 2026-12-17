
// Pass 4F: Scatter-Composite 64 Importance-Sampled Rays into 8x8 Octahedral Screen Probes
// with UE 5.8.1 DITHER_TRACE_DIRECTIONS blue-noise oct jitter and ZERO probe-level 0.5 recursive EMA.
// Packs ScreenProbeMoving fraction into sp_probe_hdr1[probe_idx].w for spatial filtering & FastUpdateMode.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<storage, read> sp_trace_rad: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> sp_ray_meta: array<u32>;
@group(0) @binding(3) var<storage, read> sp_ctrl: array<u32>;
@group(0) @binding(4) var<storage, read_write> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(5) var out_sp_oct: texture_storage_2d<rgba16float, write>;

const SP_RAD_FIXED_SCALE: f32 = 65536.0;

var<workgroup> wg_acc_r: array<atomic<u32>, 64>;
var<workgroup> wg_acc_g: array<atomic<u32>, 64>;
var<workgroup> wg_acc_b: array<atomic<u32>, 64>;
var<workgroup> wg_acc_w: array<atomic<u32>, 64>;
var<workgroup> wg_min_t: array<atomic<u32>, 64>;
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

  let probe_idx = u32(pc.y * grid_w + pc.x);
  let total_probes = u32(grid_w * grid_h) + min(sp_ctrl[1], max_adaptive);
  let flat = lid.y * 8u + lid.x;
  let oct_px = pc * 8 + vec2<i32>(lid.xy);
  if (probe_idx >= total_probes) {
    textureStore(out_sp_oct, oct_px, vec4<f32>(0.0));
    return;
  }

  atomicStore(&wg_acc_r[flat], 0u);
  atomicStore(&wg_acc_g[flat], 0u);
  atomicStore(&wg_acc_b[flat], 0u);
  atomicStore(&wg_acc_w[flat], 0u);
  atomicStore(&wg_min_t[flat], 65535u);
  if (flat == 0u) {
    atomicStore(&wg_moving_cnt, 0u);
    atomicStore(&wg_traced_cnt, 0u);
    wg_hdr1 = sp_probe_hdr1[probe_idx];
  }
  workgroupBarrier();

  let base_valid = floor(wg_hdr1.w + 0.001);
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  if (base_valid >= 0.5) {
    let rinfo = sp_ray_meta[probe_idx * 64u + flat];
    let is_active = (rinfo >> 16u) & 1u;
    if (is_active != 0u) {
      let rx = rinfo & 0x3fu;
      let ry = (rinfo >> 6u) & 0x3fu;
      let lvl = (rinfo >> 12u) & 0xfu;
      let shift = 2u - lvl;
      let mip_size = 8.0 * f32(1u << shift);
      let sample_weight = (8.0 / mip_size) * (8.0 / mip_size);

      let tr = sp_trace_rad[probe_idx * 64u + flat];
      let hit_t = abs(tr.a);
      if (hit_t > 1e-4) {
        atomicAdd(&wg_traced_cnt, 1u);
        if (tr.a < 0.0) {
          atomicAdd(&wg_moving_cnt, 1u);
        }
        // UE 5.8.1 DITHER_TRACE_DIRECTIONS: blue-noise sub-texel dither on subdivided rays.
        var p_idx = (ry >> shift) * 8u + (rx >> shift);
        if (shift > 0u) {
          let frame_u = u32(u_lumen.screen_frame.z);
          let bn = lumen_upsample_blue_noise(pc * 8 + vec2<i32>(i32(rx), i32(ry)), frame_u) - vec2<f32>(0.5);
          let oct_f = (vec2<f32>(f32(rx), f32(ry)) + vec2<f32>(0.5)) / f32(1u << shift) + bn * 0.35;
          let dithered = clamp(vec2<i32>(floor(oct_f)), vec2<i32>(0), vec2<i32>(7));
          p_idx = u32(dithered.y) * 8u + u32(dithered.x);
        }

        let w_rad = max(tr.rgb, vec3<f32>(0.0)) * sample_weight;
        atomicAdd(&wg_acc_r[p_idx], u32(w_rad.r * SP_RAD_FIXED_SCALE + 0.5));
        atomicAdd(&wg_acc_g[p_idx], u32(w_rad.g * SP_RAD_FIXED_SCALE + 0.5));
        atomicAdd(&wg_acc_b[p_idx], u32(w_rad.b * SP_RAD_FIXED_SCALE + 0.5));
        atomicAdd(&wg_acc_w[p_idx], u32(sample_weight * 4096.0 + 0.5));
        atomicMin(&wg_min_t[p_idx], u32(clamp(hit_t / max_dist, 0.002, 1.0) * 65535.0));
      }
    }
  }
  workgroupBarrier();

  let w_u = atomicLoad(&wg_acc_w[flat]);
  if (base_valid < 0.5 || w_u == 0u) {
    textureStore(out_sp_oct, oct_px, vec4<f32>(0.0));
  } else {
    let inv_w = 4096.0 / (f32(w_u) * SP_RAD_FIXED_SCALE);
    let curr_rad = vec3<f32>(
      f32(atomicLoad(&wg_acc_r[flat])),
      f32(atomicLoad(&wg_acc_g[flat])),
      f32(atomicLoad(&wg_acc_b[flat])),
    ) * inv_w;
    let min_hit_norm = clamp(f32(atomicLoad(&wg_min_t[flat])) / 65535.0, 0.002, 1.0);
    // Pure current-frame probe radiance (NO probe-level 0.5 recursive EMA!).
    textureStore(out_sp_oct, oct_px, vec4<f32>(curr_rad, min_hit_norm));
  }

  if (flat == 0u && base_valid >= 0.5) {
    let traced = max(f32(atomicLoad(&wg_traced_cnt)), 1.0);
    let moving_frac = clamp(f32(atomicLoad(&wg_moving_cnt)) / traced, 0.0, 0.999);
    sp_probe_hdr1[probe_idx] = vec4<f32>(wg_hdr1.xyz, base_valid + moving_frac);
  }
}
