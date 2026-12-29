
// Pass RC-3: Allocate newly marked USED cells from LIFO FreeList / bump allocator
// and accumulate the 16-bucket log2 update priority histogram in UE 5.9.0 trace-cost units
// (downsampled cost = 1 for probes >= DownsampleDistanceFromCamera [40m], normal cost = 4).

__FX_TPL_0__

const RC_PROBE_TRACE_COST_DOWNSAMPLED: i32 = 1;
const RC_PROBE_TRACE_COST_NORMAL: i32 = 4;

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_indir_curr: array<u32>;
@group(0) @binding(2) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(3) var<storage, read> rc_free_list: array<u32>;
@group(0) @binding(4) var<storage, read_write> rc_ctrl: array<atomic<i32>>;

fn rc_probe_is_far_downsampled(probe_center: vec3<f32>) -> bool {
  let ds_dist = bitcast<f32>(u_rc.params5.z);
  if (ds_dist <= 0.0) {
    return false;
  }
  let res_f = f32(u_rc.params0.x);
  let cam_approx = (u_rc.clipmap_origin[0].xyz + vec3<f32>(res_f * 0.5)) * u_rc.clipmap_origin[0].w;
  let d = probe_center - cam_approx;
  return dot(d, d) >= ds_dist * ds_dist;
}

fn rc_priority_bucket(
  last_traced: u32,
  frame_num: u32,
  clipmap: u32,
  stale_global: bool,
  stale_local: bool,
  local_jump: bool,
) -> u32 {
  if (last_traced == RC_FRAME_NEVER_TRACED) {
    return 0u;
  }
  if (stale_global || (stale_local && local_jump)) {
    return 1u;
  }
  // UE 5.9.0 LumenRadianceCacheUpdate.usf:280-284: preserve strict age / (clipmap + 1) LRU
  // ordering across buckets 1..15 during smooth local-light motion without flat-bucket collapse
  // or 1/4-res downsampling.
  let age = max(select(1u, frame_num - last_traced, frame_num > last_traced), 1u);
  let boosted_age = select(age, age * 8u, stale_local);
  let weighted = max(boosted_age / (clipmap + 1u), 1u);
  let l2 = min(firstLeadingBit(weighted), 14u);
  return clamp(15u - l2, 1u, 15u);
}

@compute @workgroup_size(256, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (u_rc.params2.y == 0u) {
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
  let entry = rc_indir_curr[idx];
  if (entry == RC_INVALID_PROBE_INDEX) {
    return;
  }

  let clipmap = idx / vol;
  let frame_num = u_rc.params1.x;
  let spacing = u_rc.clipmap_origin[clipmap].w;

  if (entry == RC_USED_PROBE_INDEX) {
    let rem = idx - clipmap * vol;
    let lz = i32(rem / plane);
    let ly = i32((rem % plane) / res);
    let lx = i32(rem % res);
    let origin_cell = vec3<i32>(round(u_rc.clipmap_origin[clipmap].xyz));
    let wc = origin_cell + vec3<i32>(lx, ly, lz);

    let prev_free = atomicSub(&rc_ctrl[1], 1);
    var probe_idx: u32 = RC_INVALID_PROBE_INDEX;
    if (prev_free > 0) {
      let free_idx = u32(prev_free - 1);
      if (free_idx < max_probes) {
        probe_idx = rc_free_list[free_idx];
      }
    } else {
      let bumped = atomicAdd(&rc_ctrl[0], 1);
      if (bumped >= 0 && u32(bumped) < max_probes) {
        probe_idx = u32(bumped);
      }
    }

    if (probe_idx < max_probes) {
      rc_indir_curr[idx] = probe_idx;
      rc_meta[probe_idx] = RcProbeMeta(
        vec4<i32>(wc, i32(clipmap)),
        vec4<f32>(0.0, 0.0, 0.0, 0.0),
        vec4<u32>(frame_num, RC_FRAME_NEVER_TRACED, 1u, 0u),
        vec4<u32>(0u, 0u, idx, 0u),
      );
      let probe_center = (vec3<f32>(wc) + vec3<f32>(0.5)) * spacing;
      let trace_cost = select(
        RC_PROBE_TRACE_COST_NORMAL,
        RC_PROBE_TRACE_COST_DOWNSAMPLED,
        rc_probe_is_far_downsampled(probe_center),
      );
      atomicAdd(&rc_ctrl[6], 1);
      atomicAdd(&rc_ctrl[10], 1); // bucket0Count (probe count for diagnostics)
      atomicAdd(&rc_ctrl[11], RC_PROBE_TRACE_COST_DOWNSAMPLED); // minNewProbeTraceCost
      atomicAdd(&rc_ctrl[16], trace_cost); // Bucket 0 cost
    } else {
      rc_indir_curr[idx] = RC_INVALID_PROBE_INDEX;
      atomicAdd(&rc_ctrl[8], 1); // overflowThisFrame
    }
    return;
  }

  if (entry < max_probes) {
    let m = rc_meta[entry];
    let last_traced = m.frames.y;
    let rc_epoch = u_rc.params5.x;
    let local_rc_frame = u_rc.params5.y;
    let probe_center = (vec3<f32>(m.world_cell_level.xyz) + vec3<f32>(0.5)) * spacing;
    var stale_local = false;
    if (local_rc_frame != 0u && last_traced < local_rc_frame && u_rc.local_dirty_sphere.w > 0.0) {
      stale_local = length(probe_center - u_rc.local_dirty_sphere.xyz) <= u_rc.local_dirty_sphere.w + spacing * 2.0;
    }
    let stale_global = (rc_epoch != 0u) && (m.reserved.y != rc_epoch);
    let local_jump = (u_rc.params4.w & 8u) != 0u;
    let bucket = rc_priority_bucket(last_traced, frame_num, clipmap, stale_global, stale_local, local_jump);
    let trace_cost = select(
      RC_PROBE_TRACE_COST_NORMAL,
      RC_PROBE_TRACE_COST_DOWNSAMPLED,
      rc_probe_is_far_downsampled(probe_center),
    );
    if (bucket == 0u) {
      atomicAdd(&rc_ctrl[10], 1);
      atomicAdd(&rc_ctrl[11], RC_PROBE_TRACE_COST_DOWNSAMPLED);
    }
    atomicAdd(&rc_ctrl[16u + bucket], trace_cost);
  }
}
