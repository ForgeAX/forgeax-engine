
// Pass RC-2: O(ProbeAllocator) UpdateCacheForUsedProbesCS (UE 5.9.0 LumenRadianceCacheUpdate.usf:114-165).
// Dispatched indirectly @ offset 32 (ceil(alloc_ptr/64), 1, 1) over allocated probes only.
// Reprojects live probes from rc_meta[probe_idx].world_cell_level into the single rc_indir buffer:
// - Reuses probes still marked USED or within NumFramesToKeepCachedProbesHeuristic.
// - Records new last_indir_cell in rc_meta[probe_idx].reserved.z for next frame's cs_clear_valid.
// - Evicts stale or scrolled-out probes onto the LIFO FreeList.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_indir: array<u32>;
@group(0) @binding(2) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(3) var<storage, read_write> rc_free_list: array<u32>;
@group(0) @binding(4) var<storage, read_write> rc_ctrl: array<atomic<i32>>;

fn free_probe_index(probe_idx: u32) {
  let max_probes = i32(u_rc.params0.z);
  let free_slot = atomicAdd(&rc_ctrl[1], 1);
  if (free_slot >= 0 && free_slot < max_probes) {
    rc_free_list[u32(free_slot)] = probe_idx;
  }
  rc_meta[probe_idx].world_cell_level.w = -1;
  rc_meta[probe_idx].world_offset_valid.w = 0.0;
  rc_meta[probe_idx].frames.z = 0u;
  rc_meta[probe_idx].reserved.z = RC_INVALID_PROBE_INDEX;
  atomicAdd(&rc_ctrl[7], 1);
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (u_rc.params2.y == 0u || u_rc.params2.x != 0u) {
    return;
  }
  let max_probes = u_rc.params0.z;
  let alloc_ptr = u32(clamp(atomicLoad(&rc_ctrl[0]), 0, i32(max_probes)));
  let probe_idx = gid.x;
  if (probe_idx >= alloc_ptr) {
    return;
  }

  let m = rc_meta[probe_idx];
  if (m.frames.z == 0u || m.world_cell_level.w < 0) {
    return;
  }

  let clipmap = u32(m.world_cell_level.w);
  if (clipmap >= u_rc.params0.y || u_rc.prev_clipmap_origin[clipmap].w < 0.5) {
    free_probe_index(probe_idx);
    return;
  }

  let res = u_rc.params0.x;
  let r = i32(res);
  let wc = m.world_cell_level.xyz;
  let curr_origin = vec3<i32>(round(u_rc.clipmap_origin[clipmap].xyz));
  let curr_lc = wc - curr_origin;

  var reused = false;
  if (all(curr_lc >= vec3<i32>(0)) && all(curr_lc < vec3<i32>(r))) {
    let curr_idx = rc_indir_index(curr_lc, clipmap, res);
    let marker = rc_indir[curr_idx];
    let frame_num = u_rc.params1.x;
    let last_used = m.frames.x;
    let frames_to_keep = u_rc.params1.w;

    // Pool-pressure eviction heuristic (UE 5.9.0 LumenRadianceCacheUpdate.usf:114-130).
    let alloc_now = max(atomicLoad(&rc_ctrl[0]), 0);
    let free_now = max(atomicLoad(&rc_ctrl[1]), 0);
    let num_free = max(i32(max_probes) - alloc_now + free_now, 0);
    var keep_heuristic = frames_to_keep;
    if (u32(num_free) < u_rc.params1.y) {
      keep_heuristic = min(2u, frames_to_keep);
    }

    let age_used = select(0u, frame_num - last_used, frame_num >= last_used);
    if (marker == RC_USED_PROBE_INDEX || (marker == RC_INVALID_PROBE_INDEX && age_used < keep_heuristic)) {
      reused = true;
      if (marker == RC_USED_PROBE_INDEX) {
        rc_meta[probe_idx].frames.x = frame_num;
      }
      rc_meta[probe_idx].frames.z = 1u;
      rc_meta[probe_idx].reserved.z = curr_idx;
      rc_indir[curr_idx] = probe_idx;
    }
  }

  if (!reused) {
    free_probe_index(probe_idx);
  }
}
