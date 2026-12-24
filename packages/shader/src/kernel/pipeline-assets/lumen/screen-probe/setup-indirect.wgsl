
// Pass 4D: Setup Wave-Compacted Screen Probe / Reflection HWRT Indirect Dispatch Arguments.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<storage, read_write> sp_ctrl: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> sp_indirect_args: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  // Reflections write their exact buffer capacity into ctrl[2] so 1x1 full-res reflections
  // are never truncated by Screen Probe's maxSpHwrtRays (rc_origin0.z).
  let sp_max_rays = u32(max(u_lumen.rc_origin0.z, 0.0) + 0.5);
  let explicit_cap = atomicLoad(&sp_ctrl[2]);
  let max_rays = select(sp_max_rays, explicit_cap, explicit_cap > 0u);
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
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
  let ds = select(u32(u_lumen.refl_extra.x + 0.5), 2u, u_lumen.refl_extra.x < 0.5);
  let rw = u32(max(u_lumen.screen_frame.x, 1.0) + 0.5);
  let rh = u32(max(u_lumen.screen_frame.y, 1.0) + 0.5);
  let tw = (rw + ds - 1u) / ds;
  let th = (rh + ds - 1u) / ds;
  let default_max = max(tw * th, 1u);
  let uniform_cap = select(default_max, u32(u_lumen.refl_extra.y + 0.5), u_lumen.refl_extra.y > 0.5);
  let ctrl_cap = atomicLoad(&sp_ctrl[2]);
  let max_rays = select(uniform_cap, min(uniform_cap, ctrl_cap), ctrl_cap > 0u);
  let refl_enabled = u_lumen.refl_params.z > 0.5 && u_lumen.gi_params.z > 0.5;
  let raw_cnt = atomicLoad(&sp_ctrl[0]);
  let ray_cnt = select(0u, min(raw_cnt, max_rays), refl_enabled);
  let wgs = (ray_cnt + 63u) / 64u;
  sp_indirect_args[0] = wgs;
  sp_indirect_args[1] = select(0u, 1u, wgs > 0u);
  sp_indirect_args[2] = select(0u, 1u, wgs > 0u);
  sp_indirect_args[3] = ray_cnt;
}
