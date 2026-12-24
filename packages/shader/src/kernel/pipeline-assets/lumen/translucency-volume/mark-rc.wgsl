
// Pass TV-0 / RC Multi-Producer Mark (UE 5.9.0 MarkRadianceProbesUsedByTranslucencyVolumeCS,
// LumenTranslucencyVolumeLighting.usf:42-70):
// Marks 8 trilinear Radiance Cache cells in rc_indir_curr for every HZB-visible Translucency Volume
// froxel (using clipmap_bias to share the opaque RC pool cleanly without overflow).

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<uniform> u_rc: RcUniforms;
@group(0) @binding(2) var<uniform> u_tv: TranslucencyVolumeUniforms;
@group(0) @binding(3) var t_hzb: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> rc_indir_curr: array<u32>;

__FX_TPL_1__

fn tv_find_rc_clipmap_for_mark(wp: vec3<f32>) -> u32 {
  let res = f32(u_rc.params0.x);
  let num_clipmaps = u_rc.params0.y;
  let max_c = res - 1.0;
  for (var c: u32 = 0u; c < num_clipmaps; c = c + 1u) {
    let origin_f = u_rc.clipmap_origin[c];
    let origin_cell = vec3<i32>(round(origin_f.xyz));
    let spacing = origin_f.w;
    let f = wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
    let edge_lo = min(f.x, min(f.y, f.z));
    let edge_hi = min(max_c - f.x, min(max_c - f.y, max_c - f.z));
    if (min(edge_lo, edge_hi) > 0.01) {
      return c;
    }
  }
  return num_clipmaps;
}

fn tv_mark_rc_trilinear_corners(wp: vec3<f32>, clipmap: u32) {
  let res = i32(u_rc.params0.x);
  let origin_f = u_rc.clipmap_origin[clipmap];
  let origin_cell = vec3<i32>(round(origin_f.xyz));
  let spacing = origin_f.w;
  let f = wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  let max_c = f32(res - 1);
  if (f.x < 0.0 || f.x > max_c || f.y < 0.0 || f.y > max_c || f.z < 0.0 || f.z > max_c) {
    return;
  }
  let base = vec3<i32>(floor(f));
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(res - 1));
        rc_indir_curr[rc_indir_index(lc, clipmap, u_rc.params0.x)] = RC_USED_PROBE_INDEX;
      }
    }
  }
}

@compute @workgroup_size(4, 4, 4)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let _keep_u = u_lumen.gi_params.z;
  if (u_rc.params2.y == 0u || u_tv.rc_params.z == 0u) {
    return;
  }
  if (any(gid >= u_tv.grid_size.xyz)) {
    return;
  }
  if (!tv_is_froxel_visible(gid, t_hzb)) {
    return;
  }
  let clipmap_bias = u_tv.rc_params.x;
  // Match UE LumenTranslucencyVolumeLighting.usf:54: disable jitter when sharing opaque RC
  // with clipmap bias > 0 so mid-air probes don't churn every frame.
  let jitter = select(vec3<f32>(0.5), u_tv.frame_jitter.xyz, clipmap_bias == 0u);
  let wp = tv_cell_world_pos(gid, jitter);
  let raw_clipmap = tv_find_rc_clipmap_for_mark(wp);
  let num_clipmaps = u_rc.params0.y;
  if (raw_clipmap >= num_clipmaps) {
    return;
  }
  let clipmap = min(raw_clipmap + clipmap_bias, num_clipmaps - 1u);
  tv_mark_rc_trilinear_corners(wp, clipmap);
}
