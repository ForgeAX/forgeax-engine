
// Pass RC-5: Enqueue selected probes from compact rc_meta[0..maxProbes] into rc_trace_list
// using UE 5.9.0 distance-based trace cost accounting (1 unit >= 40m vs 4 units < 40m).
// Scans only the physical pool (maxProbes / 64 WGs) instead of all indirection cells.

__FX_TPL_0__

const RC_PROBE_TRACE_COST_DOWNSAMPLED: i32 = 1;
const RC_PROBE_TRACE_COST_NORMAL: i32 = 4;

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(2) var<storage, read_write> rc_ctrl: array<atomic<i32>>;
@group(0) @binding(3) var<storage, read_write> rc_trace_list: array<RcTraceEntry>;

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
  let age = max(select(1u, frame_num - last_traced, frame_num > last_traced), 1u);
  let boosted_age = select(age, age * 8u, stale_local);
  let weighted = max(boosted_age / (clipmap + 1u), 1u);
  let l2 = min(firstLeadingBit(weighted), 14u);
  return clamp(15u - l2, 1u, 15u);
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (u_rc.params2.y == 0u) {
    return;
  }
  let probe_idx = gid.x;
  if (probe_idx >= u_rc.params0.z) {
    return;
  }

  let m = rc_meta[probe_idx];
  if (m.frames.z == 0u || m.world_cell_level.w < 0) {
    return;
  }
  let clipmap = u32(m.world_cell_level.w);
  if (clipmap >= u_rc.params0.y) {
    return;
  }

  let frame_num = u_rc.params1.x;
  let max_trace = i32(u_rc.params1.z);
  let max_bucket = atomicLoad(&rc_ctrl[3]);
  let max_from_bucket = atomicLoad(&rc_ctrl[4]);
  let b0_downsample = u32(max(atomicLoad(&rc_ctrl[5]), 0));

  let spacing = u_rc.clipmap_origin[clipmap].w;
  let probe_center = (vec3<f32>(m.world_cell_level.xyz) + vec3<f32>(0.5)) * spacing;
  let is_far = rc_probe_is_far_downsampled(probe_center);
  let trace_cost = select(RC_PROBE_TRACE_COST_NORMAL, RC_PROBE_TRACE_COST_DOWNSAMPLED, is_far);

  let rc_epoch = u_rc.params5.x;
  let local_rc_frame = u_rc.params5.y;
  let stale_local =
    (local_rc_frame != 0u) &&
    (m.frames.y < local_rc_frame) &&
    (u_rc.local_dirty_sphere.w > 0.0) &&
    (length(probe_center - u_rc.local_dirty_sphere.xyz) <= u_rc.local_dirty_sphere.w + spacing * 2.0);
  let stale_global = (rc_epoch != 0u) && (m.reserved.y != rc_epoch);
  let local_jump = (u_rc.params4.w & 8u) != 0u;
  let bucket = i32(rc_priority_bucket(m.frames.y, frame_num, clipmap, stale_global, stale_local, local_jump));
  var admit = false;
  // Probes beyond DownsampleDistanceFromCamera (40m) always trace at half resolution (cost = 1).
  var downsample: u32 = select(0u, 1u, is_far);

  if (bucket == 0) {
    admit = true;
    if (b0_downsample != 0u) {
      downsample = 1u;
    }
  } else if (bucket < max_bucket) {
    admit = true;
    if ((stale_global || (stale_local && local_jump)) && b0_downsample != 0u) {
      downsample = 1u;
    }
  } else if (bucket == max_bucket) {
    let prev_cost = atomicAdd(&rc_ctrl[32u + u32(bucket)], trace_cost);
    if (prev_cost + trace_cost <= max_from_bucket) {
      admit = true;
      if ((stale_global || (stale_local && local_jump)) && b0_downsample != 0u) {
        downsample = 1u;
      }
    }
  }

  if (!admit) {
    return;
  }

  let trace_slot = atomicAdd(&rc_ctrl[2], 1);
  if (trace_slot < 0 || trace_slot >= max_trace) {
    return;
  }

  rc_trace_list[u32(trace_slot)] = RcTraceEntry(
    vec4<f32>(probe_center, spacing),
    vec4<u32>(probe_idx, clipmap, downsample, u32(trace_slot)),
  );
  rc_meta[probe_idx].frames.y = frame_num;
  rc_meta[probe_idx].frames.w = downsample;
}
