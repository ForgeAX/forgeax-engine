
__FX_RTPL_0__
// params: x = g dt / dx, y = velocity kept per step, z = speed limit, w = dt / dx
// p2: x = dry depth, y = flux depth cap, z = evaporation per step, w = fade-back per step
// p3: x = foam injection per step, y = 1 / foam speed, z = foam slope minimum, w = 1 / foam slope range
// p4: x = foam kept per step, y = bed level offset, z = dx, w = source count
@group(0) @binding(1) var t_state: texture_2d<f32>;
@group(0) @binding(3) var out_state: texture_storage_2d<__FX_RTPL_1__, write>;
@group(0) @binding(4) var t_bed: texture_2d<f32>;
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
