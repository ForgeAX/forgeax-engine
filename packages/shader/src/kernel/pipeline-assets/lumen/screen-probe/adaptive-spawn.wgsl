
// Pass 4B: UE 5.9.0 Adaptive Screen Probe Placement (LumenScreenProbeGather.usf:1734-1988).
// - Hammersley16-jittered candidate sampling across spDownsampleFactor x spDownsampleFactor tile
//   (4 / 8 / 16 candidates controlled by sp_scalability.z = spNumAdaptiveProbes).
// - Tests against 2x2 uniform probes using UE MIN_PROBE_INTERPOLATION_WEIGHT = 0.01 and
//   cross-candidate coverage checking so coplanar regions do not waste adaptive probes.
// - Spawns up to 4 distinct-plane adaptive probes per tile (into global 50% adaptive pool),
//   computing real 3D velocity world-speed (with spherical sign bit) and disocclusion state.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> sp_probe_hdr0: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> sp_probe_speed: array<f32>;
@group(0) @binding(6) var<storage, read_write> sp_ctrl: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> sp_adaptive_header: array<u32>;
@group(0) @binding(8) var<storage, read_write> sp_adaptive_indices: array<u32>;
@group(0) @binding(9) var<storage, read_write> sp_adaptive_tile: array<u32>;
@group(0) @binding(10) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(11) var t_scene_velocity: texture_2d<u32>;

const SP_MIN_PROBE_INTERPOLATION_WEIGHT: f32 = 0.01;
const SP_MAX_ADAPTIVE_SLOTS_PER_TILE: u32 = 4u;

var<workgroup> wg_cand_wp: array<vec4<f32>, 16>;    // xyz = wp, w = cam_d
var<workgroup> wg_cand_wn: array<vec4<f32>, 16>;    // xyz = wn, w = error (0 if covered)
var<workgroup> wg_cand_px: array<vec2<i32>, 16>;    // full-res pixel coordinate
var<workgroup> wg_cand_meta: array<u32, 16>;        // bit0 = spherical, bit1 = disoccluded
var<workgroup> wg_cand_speed: array<f32, 16>;       // 3D world-space object speed

fn sp_tile_jitter(frame_u: u32, tile_size: i32) -> vec2<i32> {
  let s = lumen_sobol8(frame_u);
  return clamp(vec2<i32>(floor(s * f32(tile_size))), vec2<i32>(0), vec2<i32>(tile_size - 1));
}

@compute @workgroup_size(4, 4, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let tc = vec2<i32>(wid.xy);
  if (mode_code != 2u || tc.x >= grid_w || tc.y >= grid_h) {
    return;
  }

  let flat = lid.y * 4u + lid.x;
  let tile_size_u = select(u32(u_lumen.sp_scalability.x + 0.5), 16u, u_lumen.sp_scalability.x < 1.0);
  let tile_size = i32(tile_size_u);
  let tile_size_f = f32(tile_size);
  let num_cands = clamp(
    select(u32(u_lumen.sp_scalability.z + 0.5), 8u, u_lumen.sp_scalability.z < 1.0),
    4u,
    16u,
  );
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let n_mode = u32(u_lumen.screen_frame.w + 0.5);
  let frame_u = u32(u_lumen.screen_frame.z);
  let tile_jit = vec2<f32>(sp_tile_jitter(frame_u, tile_size));

  // UE 5.9.0 LumenScreenProbeGather.usf:1734-1740 GetAdaptiveSampleCoord:
  // Hammersley16 + PCG3D jittered candidate positions across tile_size x tile_size.
  let seed_h = lumen_pcg3d(vec3<u32>(u32(tc.x), u32(tc.y), frame_u & 7u)).xy;
  let h16 = fract(
    lumen_hammersley(flat, num_cands) + vec2<f32>(seed_h & vec2<u32>(0xffffu)) * (1.0 / 65536.0),
  );
  let cand_off = clamp(vec2<i32>(floor(h16 * tile_size_f)), vec2<i32>(0), vec2<i32>(tile_size - 1));
  let px = clamp(tc * tile_size + cand_off, vec2<i32>(0), d_dims - vec2<i32>(1));

  var cand_wp = vec4<f32>(0.0);
  var cand_wn = vec4<f32>(0.0);
  var cand_meta = 0u;
  var cand_speed = 0.0;

  if (flat < num_cands) {
    let depth = textureLoad(t_depth, px, 0);
    if (depth > 0.0) {
      let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
      let raw_n4 = textureLoad(t_normal, np, 0);
      let raw_n = raw_n4.xyz;
      if (dot(raw_n, raw_n) > 1e-4) {
        let is_foliage = lumen_has_spherical_visibility(u32(max(raw_n4.w, 0.0) + 0.5));
        cand_meta = select(0u, 1u, is_foliage);
        // UE 5.9.0 LumenScreenProbeGather.cpp:143,2243-2244:
        // Relax foliage interpolation depth weight to 0.25x (-2500 vs -10000).
        let depth_w_scale = select(-10000.0, -2500.0, is_foliage);
        let wn = lumen_decode_normal(raw_n, n_mode, u_lumen.inv_view);
        let wp = lumen_reconstruct_world(uv, depth, u_lumen.inv_view_proj);
        let cam_d = max(length(wp - u_lumen.cam_pos_maxdist.xyz), 0.25);

        // UE 5.9.0 CalculateUniformUpsampleInterpolationWeights: subtract tile_jit and use BilinearExpand = 1.
        let full_coord = clamp(vec2<f32>(px) - tile_jit, vec2<f32>(0.0), vec2<f32>(d_dims - vec2<i32>(1)));
        let base = clamp(
          vec2<i32>(floor(full_coord / tile_size_f)),
          vec2<i32>(0),
          max(vec2<i32>(grid_w - 2, grid_h - 2), vec2<i32>(0)),
        );
        let bilin_f = clamp(
          (full_coord - vec2<f32>(base * tile_size) + vec2<f32>(1.0)) / (tile_size_f + 2.0),
          vec2<f32>(0.0),
          vec2<f32>(1.0),
        );

        var w_sum = 0.0;
        for (var dy = 0; dy <= 1; dy = dy + 1) {
          let wy = select(1.0 - bilin_f.y, bilin_f.y, dy == 1);
          for (var dx = 0; dx <= 1; dx = dx + 1) {
            let wx = select(1.0 - bilin_f.x, bilin_f.x, dx == 1);
            let npc = clamp(base + vec2<i32>(dx, dy), vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
            let nidx = u32(npc.y * grid_w + npc.x);
            let h1 = sp_probe_hdr1[nidx];
            if (h1.w < 0.5) {
              continue;
            }
            let h0 = sp_probe_hdr0[nidx];
            let plane_d = abs(dot(h0.xyz - wp, wn));
            let rel_sq = (plane_d / cam_d) * (plane_d / cam_d);
            w_sum += wx * wy * exp2(depth_w_scale * rel_sq);
          }
        }
        if (w_sum < SP_MIN_PROBE_INTERPOLATION_WEIGHT) {
          cand_wp = vec4<f32>(wp, cam_d);
          cand_wn = vec4<f32>(wn, 1.0 - w_sum);
          // Compute real 3D velocity world-speed and disocclusion for adaptive probes
          // so moving objects covered by adaptive probes properly trigger IsTraceMoving & FastUpdateMode.
          if (u_lumen.refl_params.w > 0.5) {
            let reproj = lumen_reproject_pixel(uv, depth, t_scene_velocity, u_lumen);
            var pt_disocc = true;
            if (reproj.valid) {
              let g_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
              let hp = clamp(
                vec2<i32>(reproj.prev_uv * vec2<f32>(g_dims)),
                vec2<i32>(0),
                g_dims - vec2<i32>(1),
              );
              let pg = textureLoad(t_gi_geom_hist, hp, 0);
              let exp_prev_d = max(length(wp - u_lumen.prev_cam_pos.xyz), 0.1);
              let vdir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);
              let ndv = saturate(dot(wn, vdir));
              let base_tol = exp_prev_d * 0.012 / max(mix(0.1, 1.0, ndv), 0.1);
              let d_tol = select(base_tol, base_tol * 3.0, reproj.has_obj_vel);
              if (pg.z > 1e-3 && abs(pg.z - exp_prev_d) < d_tol && lumen_unpack_gi_frames(pg.w) >= 4.0) {
                pt_disocc = false;
              }
              if (reproj.has_obj_vel) {
                let prev_wp = lumen_reconstruct_prev_world_3d(
                  uv,
                  reproj.prev_uv,
                  wp,
                  t_scene_velocity,
                  t_gi_geom_hist,
                  u_lumen,
                );
                cand_speed = length(wp - prev_wp);
              }
            }
            if (pt_disocc) {
              cand_meta |= 2u;
            }
          }
        }
      }
    }
  }

  wg_cand_wp[flat] = cand_wp;
  wg_cand_wn[flat] = cand_wn;
  wg_cand_px[flat] = px;
  wg_cand_meta[flat] = cand_meta;
  wg_cand_speed[flat] = cand_speed;
  workgroupBarrier();

  if (flat == 0u) {
    let max_adaptive = u32(u_lumen.rc_origin0.y + 0.5);
    let uniform_count = u32(grid_w * grid_h);
    let tile_idx = u32(tc.y * grid_w + tc.x);

    var picked: array<u32, 4>;
    var picked_cnt = 0u;
    var picked_mask = 0u;

    // Cross-candidate coverage loop: greedily select up to 4 distinct uncovered planes.
    for (var slot = 0u; slot < SP_MAX_ADAPTIVE_SLOTS_PER_TILE; slot = slot + 1u) {
      var best_i = 16u;
      var best_err = 0.0;
      for (var i = 0u; i < num_cands; i = i + 1u) {
        if ((picked_mask & (1u << i)) != 0u) {
          continue;
        }
        let e = wg_cand_wn[i].w;
        if (e <= best_err) {
          continue;
        }
        let p_wp = wg_cand_wp[i];
        let p_wn = wg_cand_wn[i].xyz;
        let dw = select(-10000.0, -2500.0, (wg_cand_meta[i] & 1u) != 0u);
        var covered = false;
        for (var k = 0u; k < picked_cnt; k = k + 1u) {
          let prev_i = picked[k];
          let prev_wp = wg_cand_wp[prev_i];
          let prev_wn = wg_cand_wn[prev_i].xyz;
          let pd = abs(dot(prev_wp.xyz - p_wp.xyz, p_wn)) / max(p_wp.w, 0.25);
          if (exp2(dw * pd * pd) >= SP_MIN_PROBE_INTERPOLATION_WEIGHT && dot(prev_wn, p_wn) >= 0.25) {
            covered = true;
            break;
          }
        }
        if (!covered) {
          best_err = e;
          best_i = i;
        }
      }
      if (best_i >= 16u) {
        break;
      }
      picked[picked_cnt] = best_i;
      picked_mask |= (1u << best_i);
      picked_cnt += 1u;
    }

    if (picked_cnt > 0u) {
      let base_slot = atomicAdd(&sp_ctrl[1], picked_cnt);
      var written = 0u;
      for (var k = 0u; k < picked_cnt; k = k + 1u) {
        let a_idx = base_slot + k;
        if (a_idx >= max_adaptive) {
          break;
        }
        let ci = picked[k];
        let g_idx = uniform_count + a_idx;
        let cpx = wg_cand_px[ci];
        let c_meta = wg_cand_meta[ci];
        let is_sph = (c_meta & 1u) != 0u;
        let is_disocc = (c_meta & 2u) != 0u;
        let spd = max(wg_cand_speed[ci], 0.0);
        sp_probe_hdr0[g_idx] = wg_cand_wp[ci];
        sp_probe_hdr1[g_idx] = vec4<f32>(wg_cand_wn[ci].xyz, select(1.0, 2.0, is_disocc));
        sp_probe_speed[g_idx] = select(spd, -(spd + 1e-5), is_sph);
        sp_adaptive_tile[a_idx] = (u32(cpx.x) & 0xffffu) | ((u32(cpx.y) & 0xffffu) << 16u);
        sp_adaptive_indices[tile_idx * SP_MAX_ADAPTIVE_SLOTS_PER_TILE + k] = a_idx;
        written += 1u;
      }
      sp_adaptive_header[tile_idx] = written;
    }
  }
}
