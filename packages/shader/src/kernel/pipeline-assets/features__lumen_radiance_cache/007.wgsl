
// Pass RC-2: UpdateCacheForUsedProbesCS (UE 5.8.1 LumenRadianceCacheUpdate.usf:74-149).
// Reprojects previous-frame allocated probes into current clipmap origins:
// - Reuses probes still marked USED or within NumFramesToKeepCachedProbesHeuristic
//   (fixing UE 5.8.1 line 113 which omitted the Heuristic under pool pressure).
// - Evicts stale or scrolled-out probes onto the LIFO FreeList.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read> rc_indir_prev: array<u32>;
@group(0) @binding(2) var<storage, read_write> rc_indir_curr: array<u32>;
@group(0) @binding(3) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(4) var<storage, read_write> rc_free_list: array<u32>;
@group(0) @binding(5) var<storage, read_write> rc_ctrl: array<atomic<i32>>;

fn free_probe_index(probe_idx: u32) {
  let max_probes = i32(u_rc.params0.z);
  let free_slot = atomicAdd(&rc_ctrl[1], 1);
  if (free_slot >= 0 && free_slot < max_probes) {
    rc_free_list[u32(free_slot)] = probe_idx;
  }
  rc_meta[probe_idx].world_cell_level.w = -1;
  rc_meta[probe_idx].world_offset_valid.w = 0.0;
  rc_meta[probe_idx].frames.z = 0u;
  atomicAdd(&rc_ctrl[7], 1);
}

@compute @workgroup_size(256, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (u_rc.params2.y == 0u || u_rc.params2.x != 0u) {
    return;
  }
  let res = u_rc.params0.x;
  let num_clipmaps = u_rc.params0.y;
  let plane = res * res;
  let vol = plane * res;
  let total_cells = num_clipmaps * vol;
  let idx = gid.x;
  if (idx >= total_cells) {
    return;
  }

  let max_probes = u_rc.params0.z;
  let prev_probe = rc_indir_prev[idx];
  if (prev_probe >= max_probes) {
    return;
  }

  let clipmap = idx / vol;
  if (u_rc.prev_clipmap_origin[clipmap].w < 0.5) {
    free_probe_index(prev_probe);
    return;
  }

  let rem = idx - clipmap * vol;
  let lz = i32(rem / plane);
  let ly = i32((rem % plane) / res);
  let lx = i32(rem % res);

  let prev_origin = vec3<i32>(round(u_rc.prev_clipmap_origin[clipmap].xyz));
  let curr_origin = vec3<i32>(round(u_rc.clipmap_origin[clipmap].xyz));
  let wc = prev_origin + vec3<i32>(lx, ly, lz);
  let curr_lc = wc - curr_origin;
  let r = i32(res);

  var reused = false;
  if (all(curr_lc >= vec3<i32>(0)) && all(curr_lc < vec3<i32>(r))) {
    let curr_idx = rc_indir_index(curr_lc, clipmap, res);
    let marker = rc_indir_curr[curr_idx];
    let frame_num = u_rc.params1.x;
    let last_used = rc_meta[prev_probe].frames.x;
    let frames_to_keep = u_rc.params1.w;

    // Pool-pressure eviction heuristic (UE 5.8.1 LumenRadianceCacheUpdate.usf:108-113 fixed).
    let alloc_now = max(atomicLoad(&rc_ctrl[0]), 0);
    let free_now = max(atomicLoad(&rc_ctrl[1]), 0);
    let num_free = max(i32(max_probes) - alloc_now + free_now, 0);
    var keep_heuristic = frames_to_keep;
    if (u32(num_free) < u_rc.params1.y) {
      keep_heuristic = min(2u, frames_to_keep);
    }

    let age_used = select(0u, frame_num - last_used, frame_num >= last_used);
    if (marker == RC_USED_PROBE_INDEX || age_used < keep_heuristic) {
      reused = true;
      if (marker == RC_USED_PROBE_INDEX) {
        rc_meta[prev_probe].frames.x = frame_num;
      }
      rc_meta[prev_probe].world_cell_level = vec4<i32>(wc, i32(clipmap));
      rc_meta[prev_probe].frames.z = 1u;
      rc_indir_curr[curr_idx] = prev_probe;
    }
  }

  if (!reused) {
    free_probe_index(prev_probe);
  }
}
