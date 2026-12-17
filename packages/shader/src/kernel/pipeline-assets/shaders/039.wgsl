
@group(0) @binding(0) var t_shadow_atlas: texture_depth_2d;

struct ShadowTileVsOut {
  @builtin(position) pos: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> ShadowTileVsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: ShadowTileVsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  return o;
}

struct ShadowTileFsOut {
  @location(0) dummy: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

@fragment
fn fs_main(in: ShadowTileVsOut) -> ShadowTileFsOut {
  let dims = vec2<i32>(textureDimensions(t_shadow_atlas, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  return ShadowTileFsOut(vec4<f32>(0.0), textureLoad(t_shadow_atlas, px, 0));
}
