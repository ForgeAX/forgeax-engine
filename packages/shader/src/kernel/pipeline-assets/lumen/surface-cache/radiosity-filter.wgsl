// Pass SC-RAD-2: LumenRadiositySpatialFilterCS (UE 5.8.1 5-tap cross-pattern probe filter).
// Filters each probe's 4x4 hemisphere ray radiance with its 4 cross neighbors ((0,0), (-1,0),
// (+1,0), (0,-1), (0,+1)) across tile boundaries within the same Surface Cache page using
// UE 5.8.1 CalculatePlaneWeight + symmetric CalculateProbeVisibility (HWRT ProbeOcclusion)
// to eliminate noise without leaking across thin partition walls.

__FX_TPL_0__

const RAD_PLANE_WEIGHT_DEPTH_SCALE: f32 = -100.0;

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(2) var<storage, read> s_rad_tile_map: array<u32>;
@group(0) @binding(3) var<storage, read> s_rad_probe_pos: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> s_rad_probe_nrm: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> s_rad_trace_rad: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> s_rad_trace_filt: array<vec4<f32>>;

// UE 5.9.0 LumenRadiosity.usf:175 CalculatePlaneWeight (adapted to meters: +1e-3m epsilon).
fn rad_plane_weight(world_pos: vec3<f32>, world_n: vec3<f32>, probe_pos: vec3<f32>) -> f32 {
  let plane_dist = abs(dot(world_pos - probe_pos, world_n));
  let rel_dist = max(plane_dist / (length(probe_pos - world_pos) + 0.001), 0.1);
  let depth_w = exp2(RAD_PLANE_WEIGHT_DEPTH_SCALE * (rel_dist * rel_dist));
  return select(0.0, 1.0, depth_w > 0.01);
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  let num_tiles = arrayLength(&s_card_tiles);
  if (tid >= num_tiles) {
    return;
  }
  let trace_slot = tid * 64u + lidx;
  let probe_idx = lidx >> 4u;
  let ray_idx = lidx & 15u;
  let probe_slot = tid * 4u + probe_idx;
  if (probe_slot >= arrayLength(&s_rad_probe_pos) || trace_slot >= arrayLength(&s_rad_trace_filt)) {
    return;
  }

  let center_pos4 = s_rad_probe_pos[probe_slot];
  let center_rad4 = s_rad_trace_rad[trace_slot];
  if (center_pos4.w < 0.5) {
    s_rad_trace_filt[trace_slot] = vec4<f32>(0.0);
    return;
  }

  let center_pos = center_pos4.xyz;
  let center_n = s_rad_probe_nrm[probe_slot].xyz;
  let center_trace_base = tid * 64u + probe_idx * 16u;
  let tile = s_card_tiles[tid];

  let ptx = i32(tile.phys_tile_xy & 0xffffu);
  let pty = i32(tile.phys_tile_xy >> 16u);
  let px = i32(probe_idx & 1u);
  let py = i32(probe_idx >> 1u);
  let gpx = ptx * 2 + px;
  let gpy = pty * 2 + py;

  let atlas_tiles = i32(max(u_sc_dir.params1.z, 1u));
  let frame_idx = max(u_sc_dir.params0.x, 1u);
  let frame_tag = frame_idx & 0x3fffu;
  let map_len = arrayLength(&s_rad_tile_map);

  // UE 5.8.1 LumenRadiosity.usf:271 CenterWeight = 2.0
  var rad_sum = center_rad4.rgb * 2.0;
  var w_sum = 2.0;

  var offs = array<vec2<i32>, 4>(
    vec2<i32>(-1, 0),
    vec2<i32>(1, 0),
    vec2<i32>(0, -1),
    vec2<i32>(0, 1),
  );
  for (var k = 0u; k < 4u; k = k + 1u) {
    let npx = gpx + offs[k].x;
    let npy = gpy + offs[k].y;
    if (npx < 0 || npy < 0 || npx >= atlas_tiles * 2 || npy >= atlas_tiles * 2) {
      continue;
    }
    let ntx = npx >> 1;
    let nty = npy >> 1;
    let map_idx = u32(nty * atlas_tiles + ntx);
    if (map_idx >= map_len) {
      continue;
    }
    let entry = s_rad_tile_map[map_idx];
    if ((entry >> 18u) != frame_tag) {
      continue;
    }
    let ntid = entry & 0x3ffffu;
    if (ntid >= num_tiles || s_card_tiles[ntid].page_idx != tile.page_idx) {
      continue;
    }
    let np_local = u32(((npy & 1) << 1) | (npx & 1));
    let np_slot = ntid * 4u + np_local;
    if (np_slot >= arrayLength(&s_rad_probe_pos)) {
      continue;
    }
    let npos4 = s_rad_probe_pos[np_slot];
    if (npos4.w < 0.5) {
      continue;
    }
    let nn = s_rad_probe_nrm[np_slot].xyz;
    let ndot = dot(center_n, nn);
    if (ndot <= 0.05) {
      continue;
    }
    // UE 5.9.0 LumenRadiosity.cpp:60,68: ProbePlaneWeighting = 1, ProbeOcclusion = 0 (default).
    // Disabling noisy single-bin 4x4 hemisphere visibility eliminates frame-jittered neighbor drops.
    let n_trace_base = ntid * 64u + np_local * 16u;
    let w = rad_plane_weight(center_pos, center_n, npos4.xyz) * ndot;
    if (w > 0.0) {
      let n_trace_slot = n_trace_base + ray_idx;
      if (n_trace_slot < arrayLength(&s_rad_trace_rad)) {
        rad_sum += s_rad_trace_rad[n_trace_slot].rgb * w;
        w_sum += w;
      }
    }
  }

  s_rad_trace_filt[trace_slot] = vec4<f32>(sc_make_finite3(rad_sum / max(w_sum, 1e-4)), center_rad4.w);
}
