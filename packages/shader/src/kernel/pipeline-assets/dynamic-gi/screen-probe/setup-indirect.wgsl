
// Pass 4D: Setup Wave-Compacted Screen Probe / Reflection HWRT Indirect Dispatch Arguments.

@group(0) @binding(0) var<uniform> u_dynamic_gi: DynamicGiUniforms;
@group(0) @binding(1) var<storage, read_write> sp_ctrl: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> sp_indirect_args: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  // Reflections write their exact buffer capacity into ctrl[2] so 1x1 full-res reflections
  // are never truncated by Screen Probe's maxSpHwrtRays (rc_origin0.z).
  let sp_max_rays = u32(max(u_dynamic_gi.rc_origin0.z, 0.0) + 0.5);
  let explicit_cap = atomicLoad(&sp_ctrl[2]);
  let max_rays = select(sp_max_rays, explicit_cap, explicit_cap > 0u);
  let mode_code = u32(u_dynamic_gi.gi_params.z + 0.5);
  let raw_cnt = atomicLoad(&sp_ctrl[0]);
  let ray_cnt = select(0u, min(raw_cnt, max_rays), mode_code > 0u);
  let wgs = (ray_cnt + 63u) / 64u;
  sp_indirect_args[0] = wgs;
  sp_indirect_args[1] = select(0u, 1u, wgs > 0u);
  sp_indirect_args[2] = select(0u, 1u, wgs > 0u);
  sp_indirect_args[3] = ray_cnt;
}

// Dedicated reflection indirect dispatch setup using refl_extra.y (maxReflHwrtRays) and ctrl[2].
@compute @workgroup_size(1, 1, 1)
fn cs_main_refl() {
  let ds = select(u32(u_dynamic_gi.refl_extra.x + 0.5), 2u, u_dynamic_gi.refl_extra.x < 0.5);
  let rw = u32(max(u_dynamic_gi.screen_frame.x, 1.0) + 0.5);
  let rh = u32(max(u_dynamic_gi.screen_frame.y, 1.0) + 0.5);
  let tw = (rw + ds - 1u) / ds;
  let th = (rh + ds - 1u) / ds;
  let default_max = max(tw * th, 1u);
  let uniform_cap = select(default_max, u32(u_dynamic_gi.refl_extra.y + 0.5), u_dynamic_gi.refl_extra.y > 0.5);
  let ctrl_cap = atomicLoad(&sp_ctrl[2]);
  let max_rays = select(uniform_cap, min(uniform_cap, ctrl_cap), ctrl_cap > 0u);
  let refl_enabled = u_dynamic_gi.refl_params.z > 0.5 && u_dynamic_gi.gi_params.z > 0.5;
  let raw_cnt = atomicLoad(&sp_ctrl[0]);
  let ray_cnt = select(0u, min(raw_cnt, max_rays), refl_enabled);
  let wgs = (ray_cnt + 63u) / 64u;
  sp_indirect_args[0] = wgs;
  sp_indirect_args[1] = select(0u, 1u, wgs > 0u);
  sp_indirect_args[2] = select(0u, 1u, wgs > 0u);
  sp_indirect_args[3] = ray_cnt;
}

// SetupAdaptiveProbeIndirectArgsCS:
// Computes active Screen Probe atlas indirect dispatch arguments after adaptive placement so
// empty adaptive rows (rows >= ceil(total_probes / grid_w)) dispatch 0 wasted workgroups.
// Buffer layout (`sp_indirect_args`, 128 B):
//   - Byte offset  0 (u32[0..3]):   1D HWRT ray trace args (written by `cs_main`)
//   - Byte offset 16 (u32[4..7]):   GroupPerProbe  = (grid_w, active_atlas_h, 1, total_probes)
//   - Byte offset 32 (u32[8..11]):  FilterOct      = (grid_w * sub_n, active_atlas_h * sub_n, 1, sub_n)
//   - Byte offset 48 (u32[12..15]): ThreadPerProbe = ((grid_w + 7) / 8, (active_atlas_h + 7) / 8, 1, total_probes)
//   - Byte offset 64 (u32[16..19]): ThreadPerProbe1D = (max((total_probes + 63) / 64, 1), 1, 1, total_probes)
@compute @workgroup_size(1, 1, 1)
fn cs_setup_probe_indirect() {
  let grid_w = max(u32(max(u_dynamic_gi.probe_grid.x, 0.0) + 0.5), 1u);
  let grid_h = max(u32(max(u_dynamic_gi.probe_grid.y, 0.0) + 0.5), 1u);
  let atlas_h = max(u32(max(u_dynamic_gi.rc_origin0.x, 0.0) + 0.5), grid_h);
  let max_adaptive = u32(max(u_dynamic_gi.rc_origin0.y, 0.0) + 0.5);
  let oct_res = select(u32(u_dynamic_gi.sp_scalability.y + 0.5), 8u, u_dynamic_gi.sp_scalability.y < 1.0);
  let sub_n = select(1u, 2u, oct_res == 16u);
  let num_adaptive = min(atomicLoad(&sp_ctrl[1]), max_adaptive);
  let uniform_cnt = grid_w * grid_h;
  let max_probes = grid_w * atlas_h;
  let total_probes = min(uniform_cnt + num_adaptive, max_probes);
  let active_atlas_h = min(atlas_h, max((total_probes + grid_w - 1u) / grid_w, 1u));

  // Offset 16: GroupPerProbe (sp-gather, sp-composite, sp-project, sp-oct-mip)
  sp_indirect_args[4] = grid_w;
  sp_indirect_args[5] = active_atlas_h;
  sp_indirect_args[6] = 1u;
  sp_indirect_args[7] = total_probes;

  // Offset 32: FilterOct (sp-filter-oct0, sp-filter-oct1, sp-filter-oct2)
  sp_indirect_args[8] = grid_w * sub_n;
  sp_indirect_args[9] = active_atlas_h * sub_n;
  sp_indirect_args[10] = 1u;
  sp_indirect_args[11] = sub_n;

  // Offset 48: ThreadPerProbe (2D 8x8 tile grid over active atlas rows)
  sp_indirect_args[12] = (grid_w + 7u) / 8u;
  sp_indirect_args[13] = (active_atlas_h + 7u) / 8u;
  sp_indirect_args[14] = 1u;
  sp_indirect_args[15] = total_probes;

  // Offset 64: ThreadPerProbe1D (tight 64-lane 1D dispatch for rc-mark-used cs_main_sp_indirect)
  sp_indirect_args[16] = max((total_probes + 63u) / 64u, 1u);
  sp_indirect_args[17] = 1u;
  sp_indirect_args[18] = 1u;
  sp_indirect_args[19] = total_probes;
}
