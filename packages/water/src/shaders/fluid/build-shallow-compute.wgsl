// Compute substep entrypoint for shallow-water body solver (Pass 0 PreSim+Advect & Pass 1 Momentum+Depth).
__FX_RTPL_0__
@group(0) @binding(1) var t_state: texture_2d<f32>;
@group(0) @binding(2) var out_state: texture_storage_2d<__FX_RTPL_1__, write>;
@group(0) @binding(3) var t_bed: texture_2d<f32>;
__FX_RTPL_2__

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_state));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  textureStore(out_state, p, fluid_shallow_step(p, dims));
}
