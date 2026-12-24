
// Pass 4D: Setup Wave-Compacted Screen Probe HWRT Indirect Dispatch Arguments.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var<storage, read_write> sp_ctrl: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> sp_indirect_args: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn cs_main() {
  let max_rays = u32(max(u_lumen.rc_origin0.z, 0.0) + 0.5);
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let raw_cnt = atomicLoad(&sp_ctrl[0]);
  let ray_cnt = select(0u, min(raw_cnt, max_rays), mode_code > 0u);
  let wgs = (ray_cnt + 63u) / 64u;
  sp_indirect_args[0] = wgs;
  sp_indirect_args[1] = select(0u, 1u, wgs > 0u);
  sp_indirect_args[2] = select(0u, 1u, wgs > 0u);
  sp_indirect_args[3] = ray_cnt;
}
