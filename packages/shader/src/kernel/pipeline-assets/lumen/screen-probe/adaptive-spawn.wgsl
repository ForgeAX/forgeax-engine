
// Pass 4B: UE 5.9.0 2-Pass Adaptive Screen Probe Placement (LumenScreenProbeGather.usf:1734-1988).
// - Pass 1 (`cs_mark_adaptive`): 64-thread (8x8) workgroups testing Hammersley16 + PCG3D + tile_jit
//   candidates (4 / 8 / 16 per tile via sp_scalability.z) against 2x2 uniform probes and writing a
//   compact per-tile 16-bit candidate mask into `sp_adaptive_mark`.
// - Pass 2 (`cs_spawn_adaptive`): 64-thread (8x8) workgroups performing cross-tile 2x2 neighbor
//   deduplication against `sp_adaptive_mark` (so tile borders never double-spawn), spawning up to
//   `spNumAdaptiveProbes` (up to 16) adaptive probes per tile into the global 50% adaptive pool,
//   with exact 3D-velocity temporal depth validation and world-space object speed.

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
@group(0) @binding(12) var<storage, read_write> sp_adaptive_mark: array<u32>;

const SP_MIN_PROBE_INTERPOLATION_WEIGHT: f32 = 0.01;
const SP_MAX_ADAPTIVE_SLOTS_PER_TILE: u32 = 16u;

var<workgroup> wg_tile_mask: array<atomic<u32>, 16>;
var<workgroup> wg_num_alloc: atomic<u32>;
var<workgroup> wg_base_idx: u32;
var<workgroup> wg_tile_count: array<atomic<u32>, 16>;

fn sp_tile_jitter(frame_u: u32, tile_size: i32) -> vec2<i32> {
  let s = lumen_sobol8(frame_u);
  return clamp(vec2<i32>(floor(s * f32(tile_size))), vec2<i32>(0), vec2<i32>(tile_size - 1));
}

fn sp_adaptive_num_cands(u: LumenUniforms) -> u32 {
  let raw = select(u32(u.sp_scalability.z + 0.5), 8u, u.sp_scalability.z < 1.0);
  if (raw <= 4u) {
    return 4u;
  }
  if (raw <= 8u) {
    return 8u;
  }
  return 16u;
}

fn sp_adaptive_samples_2d(num_cands: u32) -> vec2<u32> {
  if (num_cands <= 4u) {
    return vec2<u32>(2u, 2u);
  }
  if (num_cands <= 8u) {
    return vec2<u32>(4u, 2u);
  }
  return vec2<u32>(4u, 4u);
}

// UE 5.9.0 LumenScreenProbeGather.usf:1734-1740 GetAdaptiveSampleCoord:
// Adds tile_jit consistently so (px - tile_jit) / tile_size == tc for every valid candidate.
fn sp_adaptive_sample_coord(
  tc: vec2<i32>,
  sample_idx: u32,
  num_cands: u32,
  tile_size: i32,
  tile_jit: vec2<i32>,
  frame_u: u32,
) -> vec2<i32> {
  let seed_h = lumen_pcg3d(vec3<u32>(u32(tc.x), u32(tc.y), frame_u & 7u)).xy;
  let h16 = fract(
    lumen_hammersley(sample_idx, num_cands) + vec2<f32>(seed_h & vec2<u32>(0xffffu)) * (1.0 / 65536.0),
  );
  let cand_off = clamp(vec2<i32>(floor(h16 * f32(tile_size))), vec2<i32>(0), vec2<i32>(tile_size - 1));
  return tc * tile_size + tile_jit + cand_off;
}

// UE 5.9.0 StochasticLightingTileClassification.usf:813: exact previous-frame camera distance
// from 3D velocity (previous DeviceZ in t_scene_velocity.y + prev_inv_view_proj), eliminating the
// 3x depth-threshold hack for moving objects.
fn sp_expected_prev_dist(
  uv: vec2<f32>,
  prev_uv: vec2<f32>,
  curr_wp: vec3<f32>,
  has_obj_vel: bool,
) -> f32 {
  var prev_wp = curr_wp;
  if (has_obj_vel) {
    let v_dims = vec2<i32>(textureDimensions(t_scene_velocity, 0));
    let vp = clamp(vec2<i32>(uv * vec2<f32>(v_dims)), vec2<i32>(0), v_dims - vec2<i32>(1));
    let vel_y = textureLoad(t_scene_velocity, vp, 0).y;
    if (vel_y != 0u && vel_y != SCENE_VELOCITY_INVALID_DEPTH) {
      let prev_z = lumen_decode_scene_velocity_prev_depth(vel_y);
      if (prev_z > 0.0 && prev_z <= 1.0) {
        prev_wp = lumen_reconstruct_world(prev_uv, prev_z, u_lumen.prev_inv_view_proj);
      }
    }
  }
  return max(length(prev_wp - u_lumen.prev_cam_pos.xyz), 0.1);
}

// Pass 4B-1: ScreenProbeAdaptivePlacementMarkCS (64-thread WG, 4/8/16 candidates per uniform tile).
// Dispatch: ceil(gridW / probes_per_wg.x) x ceil(gridH / probes_per_wg.y) where
//   probes_per_wg = (4,4) for 4 cands, (2,4) for 8 cands, (2,2) for 16 cands.
@compute @workgroup_size(8, 8, 1)
fn cs_mark_adaptive(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let flat = lid.y * 8u + lid.x;
  if (flat < 16u) {
    atomicStore(&wg_tile_mask[flat], 0u);
  }
  workgroupBarrier();

  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let tile_size_u = select(u32(u_lumen.sp_scalability.x + 0.5), 16u, u_lumen.sp_scalability.x < 1.0);
  let tile_size = i32(tile_size_u);
  let tile_size_f = f32(tile_size);
  let num_cands = sp_adaptive_num_cands(u_lumen);
  let samples_2d = sp_adaptive_samples_2d(num_cands);
  let probes_per_wg = vec2<u32>(8u, 8u) / samples_2d;

  let local_tile = lid.xy / samples_2d;
  let sample_2d = lid.xy % samples_2d;
  let sample_idx = sample_2d.x + samples_2d.x * sample_2d.y;
  let local_tile_idx = local_tile.y * probes_per_wg.x + local_tile.x;
  let tc = vec2<i32>(wid.xy * probes_per_wg + local_tile);

  if (mode_code == 2u && tc.x < grid_w && tc.y < grid_h) {
    let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
    let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
    let n_mode = u32(u_lumen.screen_frame.w + 0.5);
    let frame_u = u32(u_lumen.screen_frame.z);
    let tile_jit = sp_tile_jitter(frame_u, tile_size);

    let px = sp_adaptive_sample_coord(tc, sample_idx, num_cands, tile_size, tile_jit, frame_u);
    if (px.x < d_dims.x && px.y < d_dims.y) {
      let depth = textureLoad(t_depth, px, 0);
      if (depth > 0.0) {
        let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
        let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
        let raw_n4 = textureLoad(t_normal, np, 0);
        let raw_n = raw_n4.xyz;
        if (dot(raw_n, raw_n) > 1e-4) {
          let is_foliage = lumen_has_spherical_visibility(u32(max(raw_n4.w, 0.0) + 0.5));
          // UE 5.9.0 LumenScreenProbeGather.cpp:143,2243-2244:
          // Relax foliage interpolation depth weight to 0.25x (-2500 vs -10000).
          let depth_w_scale = select(-10000.0, -2500.0, is_foliage);
          let wn = lumen_decode_normal(raw_n, n_mode, u_lumen.inv_view);
          let wp = lumen_reconstruct_world(uv, depth, u_lumen.inv_view_proj);
          let cam_d = max(length(wp - u_lumen.cam_pos_maxdist.xyz), 0.25);

          // UE 5.9.0 CalculateUniformUpsampleInterpolationWeights: subtract tile_jit & BilinearExpand = 1.
          let full_coord = clamp(vec2<f32>(px - tile_jit), vec2<f32>(0.0), vec2<f32>(d_dims - vec2<i32>(1)));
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
            atomicOr(&wg_tile_mask[local_tile_idx], 1u << sample_idx);
          }
        }
      }
    }
  }
  workgroupBarrier();

  if (sample_idx == 0u && tc.x < grid_w && tc.y < grid_h) {
    let tile_idx = u32(tc.y * grid_w + tc.x);
    sp_adaptive_mark[tile_idx] = select(0u, atomicLoad(&wg_tile_mask[local_tile_idx]), mode_code == 2u);
  }
}

// Pass 4B-2: ScreenProbeAdaptivePlacementSpawnCS (64-thread WG, cross-tile 2x2 dedup, up to 16/tile).
// Uses the same dispatch dimensions as `cs_mark_adaptive`.
@compute @workgroup_size(8, 8, 1)
fn cs_spawn_adaptive(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let flat = lid.y * 8u + lid.x;
  if (flat == 0u) {
    atomicStore(&wg_num_alloc, 0u);
    wg_base_idx = 0u;
  }
  if (flat < 16u) {
    atomicStore(&wg_tile_count[flat], 0u);
  }
  workgroupBarrier();

  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let tile_size_u = select(u32(u_lumen.sp_scalability.x + 0.5), 16u, u_lumen.sp_scalability.x < 1.0);
  let tile_size = i32(tile_size_u);
  let tile_size_f = f32(tile_size);
  let num_cands = sp_adaptive_num_cands(u_lumen);
  let samples_2d = sp_adaptive_samples_2d(num_cands);
  let probes_per_wg = vec2<u32>(8u, 8u) / samples_2d;

  let local_tile = lid.xy / samples_2d;
  let sample_2d = lid.xy % samples_2d;
  let sample_idx = sample_2d.x + samples_2d.x * sample_2d.y;
  let local_tile_idx = local_tile.y * probes_per_wg.x + local_tile.x;
  let tc = vec2<i32>(wid.xy * probes_per_wg + local_tile);
  let in_grid = mode_code == 2u && tc.x < grid_w && tc.y < grid_h;

  var b_place = false;
  var px = vec2<i32>(0);
  var cand_uv = vec2<f32>(0.0);
  var cand_depth = 0.0;
  var cand_wp = vec4<f32>(0.0);
  var cand_wn = vec3<f32>(0.0, 1.0, 0.0);
  var is_foliage = false;

  if (in_grid) {
    let tile_idx = u32(tc.y * grid_w + tc.x);
    let tile_mask = sp_adaptive_mark[tile_idx];
    if ((tile_mask & (1u << sample_idx)) != 0u) {
      let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
      let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
      let n_mode = u32(u_lumen.screen_frame.w + 0.5);
      let frame_u = u32(u_lumen.screen_frame.z);
      let tile_jit = sp_tile_jitter(frame_u, tile_size);

      px = sp_adaptive_sample_coord(tc, sample_idx, num_cands, tile_size, tile_jit, frame_u);
      if (px.x < d_dims.x && px.y < d_dims.y) {
        cand_depth = textureLoad(t_depth, px, 0);
        if (cand_depth > 0.0) {
          cand_uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
          let np = clamp(vec2<i32>(cand_uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
          let raw_n4 = textureLoad(t_normal, np, 0);
          let raw_n = raw_n4.xyz;
          if (dot(raw_n, raw_n) > 1e-4) {
            b_place = true;
            is_foliage = lumen_has_spherical_visibility(u32(max(raw_n4.w, 0.0) + 0.5));
            let depth_w_scale = select(-10000.0, -2500.0, is_foliage);
            cand_wn = lumen_decode_normal(raw_n, n_mode, u_lumen.inv_view);
            let wp = lumen_reconstruct_world(cand_uv, cand_depth, u_lumen.inv_view_proj);
            let cam_d = max(length(wp - u_lumen.cam_pos_maxdist.xyz), 0.25);
            cand_wp = vec4<f32>(wp, cam_d);

            // UE 5.9.0 LumenScreenProbeGather.usf:1887-1937 cross-tile 2x2 neighbor deduplication:
            // Check already-marked lower-index candidates across all 4 bilinear corner tiles so
            // adjacent tiles on the same plane never double-spawn adaptive probes at tile borders.
            let full_coord = clamp(vec2<f32>(px - tile_jit), vec2<f32>(0.0), vec2<f32>(d_dims - vec2<i32>(1)));
            let corner00 = clamp(
              vec2<i32>(floor(full_coord / tile_size_f)),
              vec2<i32>(0),
              max(vec2<i32>(grid_w - 2, grid_h - 2), vec2<i32>(0)),
            );
            var corner_w = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
            for (var ci = 0u; ci < 4u; ci = ci + 1u) {
              let ctc = corner00 + vec2<i32>(i32(ci & 1u), i32(ci >> 1u));
              if (ctc.x >= grid_w || ctc.y >= grid_h) {
                continue;
              }
              var cmask = sp_adaptive_mark[u32(ctc.y * grid_w + ctc.x)];
              while (cmask != 0u) {
                let c_sample = countTrailingZeros(cmask);
                cmask ^= (1u << c_sample);
                if (c_sample >= sample_idx) {
                  break;
                }
                let n_px = sp_adaptive_sample_coord(ctc, c_sample, num_cands, tile_size, tile_jit, frame_u);
                if (n_px.x >= d_dims.x || n_px.y >= d_dims.y) {
                  continue;
                }
                let n_d = textureLoad(t_depth, n_px, 0);
                if (n_d <= 0.0) {
                  continue;
                }
                let n_uv = (vec2<f32>(n_px) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
                let n_wp = lumen_reconstruct_world(n_uv, n_d, u_lumen.inv_view_proj);
                let plane_d = abs(dot(n_wp - wp, cand_wn));
                let rel_sq = (plane_d / cam_d) * (plane_d / cam_d);
                let d_w = exp2(depth_w_scale * rel_sq);
                let dist_px = abs(vec2<f32>(n_px - px));
                let sp_w = 1.0 - saturate(min(dist_px.x, dist_px.y) / tile_size_f);
                corner_w[ci] = max(corner_w[ci], d_w * sp_w);
                if (corner_w[0] + corner_w[1] + corner_w[2] + corner_w[3] >= SP_MIN_PROBE_INTERPOLATION_WEIGHT) {
                  b_place = false;
                  break;
                }
              }
              if (!b_place) {
                break;
              }
            }
          }
        }
      }
    }
  }

  var shared_list_idx = 0u;
  if (b_place) {
    shared_list_idx = atomicAdd(&wg_num_alloc, 1u);
  }
  workgroupBarrier();

  if (flat == 0u) {
    let to_alloc = atomicLoad(&wg_num_alloc);
    if (to_alloc > 0u) {
      wg_base_idx = atomicAdd(&sp_ctrl[1], to_alloc);
    }
  }
  workgroupBarrier();

  let max_adaptive = u32(u_lumen.rc_origin0.y + 0.5);
  let uniform_count = u32(grid_w * grid_h);
  let a_idx = wg_base_idx + shared_list_idx;

  if (b_place && a_idx < max_adaptive) {
    let tile_slot = atomicAdd(&wg_tile_count[local_tile_idx], 1u);
    if (tile_slot < SP_MAX_ADAPTIVE_SLOTS_PER_TILE) {
      let tile_idx = u32(tc.y * grid_w + tc.x);
      let g_idx = uniform_count + a_idx;

      // Compute real 3D velocity world-speed & 3D-velocity disocclusion for surviving adaptive probes.
      var cand_speed = 0.0;
      var is_disocc = false;
      if (u_lumen.refl_params.w > 0.5) {
        let reproj = lumen_reproject_pixel(cand_uv, cand_depth, t_scene_velocity, u_lumen);
        var pt_disocc = true;
        if (reproj.valid) {
          let g_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
          let hp = clamp(
            vec2<i32>(reproj.prev_uv * vec2<f32>(g_dims)),
            vec2<i32>(0),
            g_dims - vec2<i32>(1),
          );
          let pg = textureLoad(t_gi_geom_hist, hp, 0);
          let exp_prev_d = sp_expected_prev_dist(cand_uv, reproj.prev_uv, cand_wp.xyz, reproj.has_obj_vel);
          let vdir = lumen_safe_normalize(u_lumen.cam_pos_maxdist.xyz - cand_wp.xyz, cand_wn);
          let ndv = saturate(dot(cand_wn, vdir));
          let d_tol = exp_prev_d * 0.012 / max(mix(0.1, 1.0, ndv), 0.1);
          if (pg.z > 1e-3 && abs(pg.z - exp_prev_d) < d_tol && lumen_unpack_gi_frames(pg.w) >= 4.0) {
            pt_disocc = false;
          }
          if (reproj.has_obj_vel) {
            let prev_wp = lumen_reconstruct_prev_world_3d(
              cand_uv,
              reproj.prev_uv,
              cand_wp.xyz,
              t_scene_velocity,
              t_gi_geom_hist,
              u_lumen,
            );
            cand_speed = length(cand_wp.xyz - prev_wp);
          }
        }
        is_disocc = pt_disocc;
      }

      let spd = max(cand_speed, 0.0);
      sp_probe_hdr0[g_idx] = cand_wp;
      sp_probe_hdr1[g_idx] = vec4<f32>(cand_wn, select(1.0, 2.0, is_disocc));
      sp_probe_speed[g_idx] = select(spd, -(spd + 1e-5), is_foliage);
      sp_adaptive_tile[a_idx] = (u32(px.x) & 0xffffu) | ((u32(px.y) & 0xffffu) << 16u);
      sp_adaptive_indices[tile_idx * SP_MAX_ADAPTIVE_SLOTS_PER_TILE + tile_slot] = a_idx;
    }
  }
  workgroupBarrier();

  if (sample_idx == 0u && tc.x < grid_w && tc.y < grid_h) {
    let tile_idx = u32(tc.y * grid_w + tc.x);
    sp_adaptive_header[tile_idx] = select(
      0u,
      min(atomicLoad(&wg_tile_count[local_tile_idx]), SP_MAX_ADAPTIVE_SLOTS_PER_TILE),
      mode_code == 2u,
    );
  }
}
