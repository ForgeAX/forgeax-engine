
// Pass 4B: UE 5.8.1 Adaptive Screen Probe Spawn (1 workgroup per 16x16 tile, 4x4 sub-blocks).
// Tests each 4x4 sub-block against the 2x2 uniform probes' plane distance. Where uncovered
// (weight < 0.01 — thin pillars, arches, balustrades, curtains), spawns up to 2 distinct-plane
// adaptive probes into extra atlas rows [gridH .. atlasH).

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

var<workgroup> wg_cand_wp: array<vec4<f32>, 16>;   // xyz = wp, w = cam_d
var<workgroup> wg_cand_wn: array<vec4<f32>, 16>;   // xyz = wn, w = error (0 if covered)
var<workgroup> wg_cand_sph: array<u32, 16>;        // 1 if HasSphericalVisibility (foliage/subsurface)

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
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let n_mode = u32(u_lumen.screen_frame.w + 0.5);
  let frame_u = u32(u_lumen.screen_frame.z);
  let tile_jit = vec2<f32>(lumen_screen_tile_jitter(frame_u));

  let px = clamp(tc * 16 + vec2<i32>(lid.xy) * 4 + vec2<i32>(2, 2), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, px, 0);
  var cand_wp = vec4<f32>(0.0);
  var cand_wn = vec4<f32>(0.0);
  var cand_sph = 0u;

  if (depth > 0.0) {
    let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
    let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let raw_n4 = textureLoad(t_normal, np, 0);
    let raw_n = raw_n4.xyz;
    if (dot(raw_n, raw_n) > 1e-4) {
      let is_foliage = lumen_has_spherical_visibility(u32(max(raw_n4.w, 0.0) + 0.5));
      cand_sph = select(0u, 1u, is_foliage);
      // UE 5.9.0 LumenScreenProbeGather.cpp:143,2243-2244:
      // Relax foliage interpolation depth weight to 0.25x (-2500 vs -10000).
      let depth_w_scale = select(-10000.0, -2500.0, is_foliage);
      let wn = lumen_decode_normal(raw_n, n_mode, u_lumen.inv_view);
      let wp = lumen_reconstruct_world(uv, depth, u_lumen.inv_view_proj);
      let cam_d = max(length(wp - u_lumen.cam_pos_maxdist.xyz), 0.25);

      // UE 5.9.0 CalculateUniformUpsampleInterpolationWeights: subtract tile_jit and use BilinearExpand = 1.
      let full_coord = clamp(vec2<f32>(px) - tile_jit, vec2<f32>(0.0), vec2<f32>(d_dims - vec2<i32>(1)));
      let base = clamp(vec2<i32>(floor(full_coord / 16.0)), vec2<i32>(0), max(vec2<i32>(grid_w - 2, grid_h - 2), vec2<i32>(0)));
      let bilin_f = clamp((full_coord - vec2<f32>(base * 16) + vec2<f32>(1.0)) / 18.0, vec2<f32>(0.0), vec2<f32>(1.0));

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
      if (w_sum < 0.005) {
        cand_wp = vec4<f32>(wp, cam_d);
        cand_wn = vec4<f32>(wn, 1.0 - w_sum);
      }
    }
  }

  wg_cand_wp[flat] = cand_wp;
  wg_cand_wn[flat] = cand_wn;
  wg_cand_sph[flat] = cand_sph;
  workgroupBarrier();

  if (flat == 0u) {
    let max_adaptive = u32(u_lumen.rc_origin0.y + 0.5);
    let uniform_count = u32(grid_w * grid_h);
    let tile_idx = u32(tc.y * grid_w + tc.x);

    // Pick 1st worst uncovered sub-block.
    var best0 = 16u;
    var err0 = 0.0;
    for (var i = 0u; i < 16u; i = i + 1u) {
      let e = wg_cand_wn[i].w;
      if (e > err0) {
        err0 = e;
        best0 = i;
      }
    }

    if (best0 < 16u) {
      let p0_wp = wg_cand_wp[best0];
      let p0_wn = wg_cand_wn[best0].xyz;

      // Pick 2nd uncovered sub-block only if it is NOT coplanar with the 1st adaptive probe.
      var best1 = 16u;
      var err1 = 0.0;
      for (var i = 0u; i < 16u; i = i + 1u) {
        if (i == best0) {
          continue;
        }
        let e = wg_cand_wn[i].w;
        if (e > err1) {
          let p1_wp = wg_cand_wp[i];
          let p1_wn = wg_cand_wn[i].xyz;
          let pd = abs(dot(p0_wp.xyz - p1_wp.xyz, p1_wn)) / max(p1_wp.w, 0.25);
          let dw = select(-10000.0, -2500.0, wg_cand_sph[i] != 0u);
          if (exp2(dw * pd * pd) < 0.01 || dot(p0_wn, p1_wn) < 0.25) {
            err1 = e;
            best1 = i;
          }
        }
      }

      let want = select(1u, 2u, best1 < 16u);
      let base_slot = atomicAdd(&sp_ctrl[1], want);
      var written = 0u;
      if (base_slot < max_adaptive) {
        let a_idx0 = base_slot;
        let g_idx0 = uniform_count + a_idx0;
        let px0 = clamp(
          tc * 16 + vec2<i32>(i32(best0 & 3u) * 4 + 2, i32(best0 >> 2u) * 4 + 2),
          vec2<i32>(0),
          d_dims - vec2<i32>(1),
        );
        sp_probe_hdr0[g_idx0] = p0_wp;
        sp_probe_hdr1[g_idx0] = vec4<f32>(p0_wn, 1.0);
        sp_probe_speed[g_idx0] = select(0.0, -1e-5, wg_cand_sph[best0] != 0u);
        sp_adaptive_tile[a_idx0] = (u32(px0.x) & 0xffffu) | ((u32(px0.y) & 0xffffu) << 16u);
        sp_adaptive_indices[tile_idx * 2u + 0u] = a_idx0;
        written = 1u;
      }
      if (want == 2u && (base_slot + 1u) < max_adaptive) {
        let a_idx1 = base_slot + 1u;
        let g_idx1 = uniform_count + a_idx1;
        let px1 = clamp(
          tc * 16 + vec2<i32>(i32(best1 & 3u) * 4 + 2, i32(best1 >> 2u) * 4 + 2),
          vec2<i32>(0),
          d_dims - vec2<i32>(1),
        );
        sp_probe_hdr0[g_idx1] = wg_cand_wp[best1];
        sp_probe_hdr1[g_idx1] = vec4<f32>(wg_cand_wn[best1].xyz, 1.0);
        sp_probe_speed[g_idx1] = select(0.0, -1e-5, wg_cand_sph[best1] != 0u);
        sp_adaptive_tile[a_idx1] = (u32(px1.x) & 0xffffu) | ((u32(px1.y) & 0xffffu) << 16u);
        sp_adaptive_indices[tile_idx * 2u + 1u] = a_idx1;
        written = 2u;
      }
      sp_adaptive_header[tile_idx] = written;
    }
  }
}
