
// Pass RC-5: Enqueue selected probes from compact rc_meta[0..maxProbes] into rc_trace_list.
// Scans only the physical pool (maxProbes threads = 128 WGs) instead of all 442k indirection cells.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(2) var<storage, read_write> rc_ctrl: array<atomic<i32>>;
@group(0) @binding(3) var<storage, read_write> rc_trace_list: array<RcTraceEntry>;

fn rc_priority_bucket(last_traced: u32, frame_num: u32, clipmap: u32) -> u32 {
  if (last_traced == RC_FRAME_NEVER_TRACED) {
    return 0u;
  }
  let age = max(select(1u, frame_num - last_traced, frame_num > last_traced), 1u);
  let weighted = max(age / (clipmap + 1u), 1u);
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

  let bucket = i32(rc_priority_bucket(m.frames.y, frame_num, clipmap));
  var admit = false;
  var downsample: u32 = 0u;

  if (bucket == 0) {
    admit = true;
    downsample = b0_downsample;
  } else if (bucket < max_bucket) {
    admit = true;
  } else if (bucket == max_bucket) {
    let b_slot = atomicAdd(&rc_ctrl[32u + u32(bucket)], 1);
    if (b_slot < max_from_bucket) {
      admit = true;
    }
  }

  if (!admit) {
    return;
  }

  let trace_slot = atomicAdd(&rc_ctrl[2], 1);
  if (trace_slot < 0 || trace_slot >= max_trace) {
    return;
  }

  let spacing = u_rc.clipmap_origin[clipmap].w;
  let probe_center = (vec3<f32>(m.world_cell_level.xyz) + vec3<f32>(0.5)) * spacing;
  rc_trace_list[u32(trace_slot)] = RcTraceEntry(
    vec4<f32>(probe_center, spacing),
    vec4<u32>(probe_idx, clipmap, downsample, u32(trace_slot)),
  );
  rc_meta[probe_idx].frames.y = frame_num;
  rc_meta[probe_idx].frames.w = downsample;
}
