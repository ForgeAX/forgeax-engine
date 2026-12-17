
// Pass RC-3: Allocate newly marked USED cells from LIFO FreeList / bump allocator
// and accumulate the 16-bucket log2 update priority histogram.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read_write> rc_indir_curr: array<u32>;
@group(0) @binding(2) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(3) var<storage, read> rc_free_list: array<u32>;
@group(0) @binding(4) var<storage, read_write> rc_ctrl: array<atomic<i32>>;

fn rc_priority_bucket(last_traced: u32, frame_num: u32, clipmap: u32) -> u32 {
  if (last_traced == RC_FRAME_NEVER_TRACED) {
    return 0u;
  }
  let age = max(select(1u, frame_num - last_traced, frame_num > last_traced), 1u);
  let weighted = max(age / (clipmap + 1u), 1u);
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
        vec4<u32>(0u),
      );
      atomicAdd(&rc_ctrl[6], 1);
      atomicAdd(&rc_ctrl[16], 1); // Bucket 0 (newly allocated, never traced)
    } else {
      rc_indir_curr[idx] = RC_INVALID_PROBE_INDEX;
      atomicAdd(&rc_ctrl[8], 1); // overflowThisFrame
    }
    return;
  }

  if (entry < max_probes) {
    let last_traced = rc_meta[entry].frames.y;
    let bucket = rc_priority_bucket(last_traced, frame_num, clipmap);
    atomicAdd(&rc_ctrl[16u + bucket], 1);
  }
}
