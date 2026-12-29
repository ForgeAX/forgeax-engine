
// Pass RC-7: ComputeProbeWorldOffsetsCS (UE 5.8.1 LumenRadianceCache.usf:146-225, GBuffer mode).
// Indirectly dispatched with 1 workgroup of 64 threads per traced probe; pulls probes close to
// GBuffer surfaces out by up to +-0.25 * CellSize to prevent wall embedding and light leaking.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> rc_trace_list: array<RcTraceEntry>;
@group(0) @binding(5) var<storage, read_write> rc_meta: array<RcProbeMeta>;

var<workgroup> wg_offset_sum_x: atomic<u32>;
var<workgroup> wg_offset_sum_y: atomic<u32>;
var<workgroup> wg_offset_sum_z: atomic<u32>;
var<workgroup> wg_offset_count: atomic<u32>;

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let trace_idx = wid.x;
  if (trace_idx >= u_rc.params1.z || (u_rc.params4.w & 4u) != 0u) {
    return;
  }
  let entry = rc_trace_list[trace_idx];
  let probe_idx = entry.info.x;
  if (probe_idx >= u_rc.params0.z) {
    return;
  }
  let base_center = entry.world_center_spacing.xyz;
  let spacing = entry.world_center_spacing.w;
  let existing_offset = rc_meta[probe_idx].world_offset_valid.xyz;
  let probe_center = base_center + existing_offset;
  let cell_precision: f32 = 128.0;

  if (lid.x == 0u) {
    atomicStore(&wg_offset_sum_x, 0u);
    atomicStore(&wg_offset_sum_y, 0u);
    atomicStore(&wg_offset_sum_z, 0u);
    atomicStore(&wg_offset_count, 0u);
  }
  workgroupBarrier();

  let proj = u_lumen.view_proj * vec4<f32>(probe_center, 1.0);
  if (proj.w > 1e-4) {
    let ndc = proj.xy / proj.w;
    let probe_uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
    let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
    let inv_d = 1.0 / max(vec2<f32>(d_dims), vec2<f32>(1.0));
    let kernel_w: f32 = 16.0;
    let screen_off = select((lumen_hammersley(lid.x, 64u) - vec2<f32>(0.5)) * kernel_w, vec2<f32>(0.0), lid.x == 0u);
    let sample_uv = probe_uv + screen_off * inv_d;
    let sample_px = vec2<i32>(floor(sample_uv * vec2<f32>(d_dims)));

    if (all(sample_px >= vec2<i32>(0)) && all(sample_px < d_dims)) {
      let depth = textureLoad(t_depth, sample_px, 0);
      if (depth > 0.0) {
        let sample_wp = lumen_reconstruct_world(sample_uv, depth, u_lumen.inv_view_proj);
        let probe_dist = length(probe_center - u_lumen.cam_pos_maxdist.xyz);
        let sample_dist = length(sample_wp - u_lumen.cam_pos_maxdist.xyz);
        if (probe_dist > sample_dist - 0.05 * spacing) {
          let npx = clamp(vec2<i32>(sample_uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
          let raw_n = textureLoad(t_normal, npx, 0).xyz;
          if (dot(raw_n, raw_n) > 1e-4) {
            let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
            let view_dir = lumen_safe_normalize(u_lumen.cam_pos_maxdist.xyz - sample_wp, wn);
            let ideal_offset = (wn * 0.2 + view_dir * 0.8) * (0.75 * spacing * 0.25);
            let ideal_pos = sample_wp + ideal_offset;
            let sample_world_off = ideal_pos - base_center;
            let max_off = 0.25 * spacing;
            if (all(abs(sample_world_off) < vec3<f32>(max_off))) {
              let q_scale = cell_precision * (0.5 / spacing);
              let q_bias = cell_precision * 0.5;
              let q = vec3<u32>(clamp(round(sample_world_off * q_scale + vec3<f32>(q_bias)), vec3<f32>(0.0), vec3<f32>(cell_precision)));
              atomicAdd(&wg_offset_sum_x, q.x);
              atomicAdd(&wg_offset_sum_y, q.y);
              atomicAdd(&wg_offset_sum_z, q.z);
              atomicAdd(&wg_offset_count, 1u);
            }
          }
        }
      }
    }
  }

  workgroupBarrier();

  if (lid.x == 0u) {
    let cnt = atomicLoad(&wg_offset_count);
    if (cnt > 0u) {
      let inv_cnt = 1.0 / f32(cnt);
      let q_scale = cell_precision * (0.5 / spacing);
      let q_bias = cell_precision * 0.5;
      let sum_v = vec3<f32>(
        f32(atomicLoad(&wg_offset_sum_x)),
        f32(atomicLoad(&wg_offset_sum_y)),
        f32(atomicLoad(&wg_offset_sum_z)),
      );
      let avg_off = (sum_v * inv_cnt - vec3<f32>(q_bias)) / q_scale;
      let clamped_off = clamp(avg_off, vec3<f32>(-0.25 * spacing), vec3<f32>(0.25 * spacing));
      let old_valid = rc_meta[probe_idx].world_offset_valid.w;
      rc_meta[probe_idx].world_offset_valid = vec4<f32>(clamped_off, old_valid);
      if (length(clamped_off - existing_offset) > spacing * 0.15) {
        rc_meta[probe_idx].reserved.x = 0u;
      }
    }
  }
}
