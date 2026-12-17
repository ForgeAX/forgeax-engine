struct VsIn {
  @location(0) clip_pos: vec4<f32>,
  @location(1) color: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
};

#ifdef EDITOR_ASSISTANCE_OCCLUDED
#ifdef EDITOR_ASSISTANCE_MSAA
@group(0) @binding(0) var t_depth: texture_depth_multisampled_2d;
#else
@group(0) @binding(0) var t_depth: texture_depth_2d;
#endif
#endif

@vertex
fn vs_main(v: VsIn) -> VsOut {
  return VsOut(v.clip_pos, v.color);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
#ifdef EDITOR_ASSISTANCE_OCCLUDED
  let dim = vec2<i32>(textureDimensions(t_depth));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dim - vec2<i32>(1));
#ifdef EDITOR_ASSISTANCE_MSAA
  var scene_z = textureLoad(t_depth, px, 0);
  for (var s = 1; s < 4; s = s + 1) {
    scene_z = max(scene_z, textureLoad(t_depth, px, s));
  }
#else
  let scene_z = textureLoad(t_depth, px, 0);
#endif
  if (in.pos.z < scene_z - max(scene_z * 0.0005, 1e-4)) { discard; }
#endif
  return in.color;
}
